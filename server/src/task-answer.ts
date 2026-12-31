import { eq } from "drizzle-orm";
import { questionAnswerAvailability, type QuestionAnswerInput } from "@navi/shared/questions";
import type { Context } from "hono";
import { decideAdviceBy, type Picked } from "./advice/asked.js";
import { AdviceBusy, AdviceMoved, haltQuietly, recordStop, writeStopReply } from "./advice/halt.js";
import { bus } from "./bus.js";
import { db } from "./db/index.js";
import { scheduledMessages, tasks } from "./db/schema.js";
import { freeReviewResumeOptions } from "./free-workflow.js";
import { handoffBlockReason } from "./handoff-guard.js";
import { leaseOnArrival } from "./delivery-fence.js";
import { recoverPendingDelivery } from "./pending-delivery-recovery.js";
import { pendingMessageRow, publishPendingMessages, deliverPendingMessages } from "./pending-messages.js";
import { claimQueueSeat, type QueueSeatClaim } from "./queue-seat.js";
import { deliverAccepted } from "./reply-now.js";
import { askingAgentFor } from "./task-question.js";
import { actorOf, ownerIdOf } from "./auth/context.js";
import { claimQuestionAnswer, pickedOption, prepareQuestionRecord } from "./task-question-record.js";
import type { ConclusionTransaction } from "./regression-conclusion-commit.js";
import { queueReviewAnswer } from "./review-continuation.js";
import { ReviewSuperseded } from "./review-ownership.js";
import { questionWaitMatches, questionWaitOrigin } from "./task-wait-ownership.js";
import type { QuestionRecord } from "@navi/shared/questions";
import type { TaskRow } from "./task-store.js";
import { botAnswerLedger } from "./bot/ledger.js";
import { botHandover } from "./bot/files.js";
import { botOfActor } from "./bot/registry.js";
import { handableUploads, handUploads, type HandableUploads } from "./uploads.js";

export type TaskAnswerBody = QuestionAnswerInput & { answer?: string; attachments?: string[] };

/** 普通答复路由和远程接力代理共用的提问 CAS + 续会话实现。`chosen` = 他点的第几个，手里有编号的地方直接给（null = 自己写的）；不给就看请求里的 `picked`。 */
export async function answerTask(c: Context, taskId: string, body?: TaskAnswerBody, chosen?: number | null): Promise<Response> {
  const b = body ?? await c.req.json<TaskAnswerBody>().catch(() => ({} as TaskAnswerBody));
  if (b.answer !== undefined && typeof b.answer !== "string") return c.json({ error: "answer 必须是文本" }, 400);
  const answer = (b.answer ?? "").trim();
  if (!answer && b.answers === undefined) return c.json({ error: "answer 不能为空" }, 400);
  if (b.attachments !== undefined && (!Array.isArray(b.attachments) || b.attachments.some((path) => typeof path !== "string"))) {
    return c.json({ error: "attachments 必须是路径数组" }, 400);
  }
  if (b.questionOccurrence !== undefined && typeof b.questionOccurrence !== "string") return c.json({ error: "questionOccurrence 必须是文本" }, 400);
  const task = (await db.select().from(tasks).where(eq(tasks.id, taskId))).at(0);
  if (!task) return c.json({ error: "not found" }, 404);
  const availability = questionAnswerAvailability(task);
  if (availability === "archived") return c.json({ error: "任务已归档，先取消归档再答复", archived: true }, 409);
  const blocked = handoffBlockReason(task.handoff);
  if (blocked) return c.json({ error: blocked, handoff: true }, 409);
  if (!task.question) return c.json({ error: "该任务没有待答复的问题", status: task.status }, 409);
  if (availability === "settling") {
    return c.json({ error: "提问回合还没结束,等任务落 paused 再答复", status: task.status }, 409);
  }

  let record;
  let option: number | null;
  try {
    record = prepareQuestionRecord(task, answer, b);
    option = chosen === undefined ? pickedOption(record, b) : chosen;
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error) }, error instanceof TypeError ? 400 : 409);
  }
  // 附件随答复一起进那一轮（与回复同一条路）：投递时拼进提示词，文件在认领那一笔里交给这个任务。Bot 只能转它收到过的。
  const actor = actorOf(c);
  const bot = await botOfActor(actor);
  const given = bot ? await botHandover(bot, record.reply, b.attachments)
    : { paths: b.attachments ?? [], handed: await handableUploads(actor, b.attachments) };
  if ("error" in given) return c.json({ error: given.error }, 400);
  const delivered = await deliverAnswer(c, task, record, { attachments: given.paths, handed: given.handed, chosen: option });
  return c.json(delivered.body, delivered.status);
}

/**
 * 这一问的答复该送给谁、算不算任务的执行回合（普通答复和等着的那一批派活处理完共用，后者见 dispatch-suggestion-resolve.ts）。
 * `sideways` 见 deliverAnswer 里那段说明：不是任务执行的答复不占队列位。
 */
export async function answerRouteFor(task: TaskRow) {
  const origin = await db.transaction((transaction) => questionWaitOrigin(transaction, task), { behavior: "immediate" });
  const asker = task.mode === "single" ? await askingAgentFor(task.id, origin.kind === "ordinary" ? "single" : undefined) : null;
  const reviewRoute = origin.kind === "review" && asker?.role === "reviewer" ? await freeReviewResumeOptions(task.id) : null;
  const route = reviewRoute ?? (asker && asker.agent !== task.agentType
    ? { agent: asker.agent, executorId: asker.executorId, model: null, reasoningEffort: null }
    : {});
  const terminal = task.status === "done" || task.status === "failed" || task.status === "canceled";
  const sideways = terminal || (origin.kind !== "ordinary" && (asker?.role === "reviewer" || task.verifyRound !== null));
  return { origin, route, sideways };
}

const TAKEN = { status: 409 as const, body: { error: "问题已更新或已被答复，本次未投递，请刷新后查看" } };

/** 答的是顾问那道题的「到此为止」：认领这一问、记下决定就完，不起执行者（advice/halt.ts）。 */
async function recordHalt(c: Context, task: TaskRow, record: QuestionRecord, picked: Picked): Promise<{ status: 200 | 409; body: Record<string, unknown> }> {
  const botLedger = await botAnswerLedger(actorOf(c), task);
  let announce = () => {};
  if (!await claimQuestionAnswer(task, record, async (transaction) => {
    await recordStop(transaction, task.id, { occupancy: task.waitOwnership!.question!.occupancy }, picked);
    await botLedger?.(transaction, record);
    announce = await writeStopReply(transaction, task.id, { text: record.answer, at: record.answeredAt, answerId: record.id });
  })) return TAKEN;
  announce();
  bus.publish({ type: "task.question", taskId: task.id, updatedAt: record.answeredAt, question: null, questionOptions: null, questionItems: null, answeredQuestion: record });
  return { status: 200, body: { answered: true, resumed: false, record } };
}

/** 认领这一问并把答复送进提问的那条会话。`handed` = 附件里核过、可以交给这条任务的那几份（uploads.ts）。 */
export async function deliverAnswer(c: Context, task: TaskRow, record: QuestionRecord, options: {
  attachments?: string[];
  handed?: HandableUploads;
  /** 他点的第几个；null = 自己写的。 */
  chosen: number | null;
}): Promise<{ status: 200 | 409; body: Record<string, unknown> }> {
  const taskId = task.id;
  const picked: Picked = { text: record.answer, chosen: options.chosen };
  if (!options.attachments?.length) {
    try {
      const halted = await haltQuietly(task, picked, null, () => recordHalt(c, task, record, picked));
      if (halted) return halted;
    } catch (error) {
      if (error instanceof AdviceMoved) return TAKEN;
      if (error instanceof AdviceBusy) return { status: 409, body: { error: error.message } };
      throw error;
    }
  }
  const attachments = options.attachments?.length ? { attachments: options.attachments } : {};
  const { route, sideways } = await answerRouteFor(task);
  const answerText = record.reply;
  // 答复也是真人回合:共享项目里给别人的任务答疑,烧的是**我**的 key(§八)。
  const acting = ownerIdOf(actorOf(c));
  let reviewQueued = false;
  const execution = task.mode === "single" && !sideways;
  // 答复连同附件跟认领那一问同一笔落库，再当场送（reply-now.ts）：问题清掉了、话却没落下的话，它就再也没人送。
  // 身份在 answer_id 列上，投递时落进会话那条用户回合：删除消息与问答卡都按它认记录，不按原文猜（两次都答
  // 「可以」时原文一模一样）。
  const message = pendingMessageRow({ taskId, text: answerText, ...attachments, ...route, ownerUserId: acting, answerId: record.id });
  const accepted = { ...message, execution, ...leaseOnArrival() };
  // 派这条任务的 Bot 来答的：「代答」这笔账跟认领同一笔提交（bot/ledger.ts），没认领上不记、请求重试回放也不记第二遍。
  const botLedger = await botAnswerLedger(actorOf(c), task);
  const onClaim = async (transaction: ConclusionTransaction) => {
    reviewQueued = await queueReviewAnswer(transaction, task, message);
    if (!reviewQueued) await transaction.insert(scheduledMessages).values(accepted);
    // 答的是顾问摆的那道题：他的决定跟这句话同一笔。
    if (questionWaitMatches(task)) await decideAdviceBy(transaction, taskId, { occupancy: task.waitOwnership!.question!.occupancy }, { ...picked, id: message.id });
    await botLedger?.(transaction, record);
    await handUploads(options.handed, taskId, transaction);
  };
  try {
    if (!await claimQuestionAnswer(task, record, onClaim)) {
      return TAKEN;
    }
  } catch (error) {
    if (error instanceof ReviewSuperseded) {
      await (await import("./regression-settlement.js")).reconcileRegressionSettlements(taskId)
        .catch((failure) => console.error(`[navi] 失效审查收口待重试 ${taskId}:`, failure));
      return { status: 409, body: { error: error.message } };
    }
    throw error;
  }
  bus.publish({ type: "task.question", taskId, updatedAt: record.answeredAt, question: null, questionOptions: null, questionItems: null, answeredQuestion: record });
  if (task.workflowMode === "free") bus.publish({ type: "task.review", taskId });
  if (reviewQueued) {
    publishPendingMessages(taskId);
    void deliverPendingMessages(taskId).catch((error) => console.error(`[navi] 审查答复待投递 ${taskId}:`, error));
    return { status: 200, body: { answered: true, resumed: false, queued: true, record } };
  }
  // paused 的提问任务,答复续跑**是任务的执行回合**(selectNextInQueue 对 paused+question
  // 停队等它,它占着队列位置),必须过共用的队列认领(queue-seat.ts)——此前这里直接
  // continueTask,B 自身空闲就续跑成功,同队前项还在跑也拦不住(第 8 轮审查拦验收 2:
  // 页面发送答复后两任务并跑)。被挡时答复**不丢**:认领那一笔里落下的那一行放开租约
  // 就是一条执行型待发送消息(带执行器路由与发送者身份),页面由托盘表达
  // 「等前项结束」;轮到时让位交接/补投扫描把它作为首轮输入送进 asker 会话,恰好一次。
  // team 调度台常驻、不进队列,保持原路直送。
  //
  // **不是任务执行的答复不占位**,两类:
  // · 审查者提问(asker.role=reviewer)与未收尾的就地验证轮(verifyRound 非空)——旁路回合;
  // · 终态任务上的提问 —— 执行回合里提的问会让任务落 paused,终态上挂着的问题出自续聊回合:
  //   它以提问结束时 settle-status.ts 续聊那一支刻意让任务保持原终态、不改 paused(改了就会
  //   重新占住队列位置),答复就是又一个续聊回合。
  // 占位先把 done 改成 queued,orchestrator 就只能把 followUpFrom 写成 null:这一轮成了任务
  // 的执行回合,停止会把原任务结算成 canceled、没交卷会结算成 failed(第 9 轮审查:队列中已完成
  // 任务答复审查提问后 stop,任务从 done 变 canceled);同队有人在跑时则认领失败、答复暂存成
  // 执行型,要等整条队列跑完(2026-11-13 现场)。不在队列的终态任务认领直接放行,从没出过事。
  const start = { ...attachments, ...route, actingUserId: acting };
  if (!execution) {
    deliverAccepted(accepted, start, { team: task.mode === "team" });
    return { status: 200, body: { answered: true, resumed: true, record } };
  }
  // 答复已经收下，认领读写失败也只是晚一点送，不当成请求失败。
  const claim = await claimQueueSeat(taskId).catch((error: unknown): QueueSeatClaim =>
    ({ ok: false, transient: true, blockers: [`队列占位读写失败：${error instanceof Error ? error.message : String(error)}`] }));
  if (!claim.ok) {
    await recoverPendingDelivery([accepted], new Map(), [], `还没轮到它：${claim.blockers.join("；")}`,
      { onReleased: () => publishPendingMessages(taskId) });
    return { status: 200, body: { answered: true, resumed: false, queued: true, blockedBy: claim.blockers, record } };
  }
  deliverAccepted(accepted, start, { seat: claim.seat });
  return { status: 200, body: { answered: true, resumed: true, record } };
}
