// 顾问给出判断之后，两个人对它说的话：
//   · 用户 —— 从选择题里选一个（或者自己写一句）、推翻顾问替他定的；
//   · 执行者 —— 动手之前表态：采纳 / 部分采纳 / 拒绝。拒绝不停下来，也不回头去问顾问，写清依据和打算就接着修。
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import type { Context } from "hono";
import type { FreeReviewDisputeResolution } from "@navi/shared";
import { REVIEW_ADVICE_STANCE_LABELS, adviceChoiceText, adviceQuestionText } from "@navi/shared/review-advice";
import { actorOf, ownerIdOf } from "../auth/context.js";
import { bus } from "../bus.js";
import { db } from "../db/index.js";
import { freeReviewRounds, reviewAdvices, scheduledMessages, tasks } from "../db/schema.js";
import { consumeFreeReviewReservation, readFreeReviewReservation } from "../free-review-reservations.js";
import { withRulingGate } from "../free-review-ruling-gate.js";
import type { ConclusionTransaction } from "../regression-conclusion-commit.js";
import { turnIdentity, turnRole } from "../runs.js";
import { answerTask } from "../task-answer.js";
import { questionOccurrenceOf } from "../task-wait-ownership.js";
import { now } from "../util.js";
import { decideAskedAdvice, decisionIn } from "./asked.js";
import { stanceOf } from "./input.js";
import { decisionTold, overturnPrompt, userDecisionNote } from "./prompts.js";
import { askAboutDispute } from "./run.js";
import { ADVICE_BUSY, ADVISOR_ONLY_SUBMITS, adviceById, adviceHolds, adviceTurnActive, advicesOf, noteAdvice, patchAdvice, type AdviceRow } from "./store.js";

type TaskRow = typeof tasks.$inferSelect;

async function adviceOn(taskId: string, adviceId: string): Promise<AdviceRow> {
  const row = await adviceById(adviceId);
  if (!row || row.taskId !== taskId) throw new Error("没有这次顾问记录");
  return row;
}

/** 用户从选择题里选了一个。看驳回的等于下一档裁定，其余的等于答了任务上那道提问。 */
export async function chooseAdvice(c: Context, taskId: string, adviceId: string, input: { choice?: unknown; note?: unknown }): Promise<Response> {
  const row = await adviceOn(taskId, adviceId);
  if (row.status !== "awaiting_user" || !row.question) return c.json({ error: "这道题已经不在等你选了，刷新后再看", stale: true }, 409);
  const index = Number(input.choice);
  const choice = Number.isInteger(index) ? row.question.choices[index - 1] : undefined;
  if (!choice) return c.json({ error: `choice 要是 1–${row.question.choices.length} 里的一个` }, 400);
  const note = typeof input.note === "string" ? input.note.trim() : "";
  const text = adviceChoiceText(choice) + (note ? `\n${note}` : "");
  if (row.trigger !== "dispute") return answerAdvice(c, row, text);
  const { resolveFreeReviewDispute } = await import("../free-review-dispute.js");
  const result = await resolveFreeReviewDispute(taskId, choice.resolution!, text, { runId: row.runId!, round: row.round! });
  // 几个选项可能对应同一档裁定，按档认不出是哪一个：这里照他真点的那一个记。
  await patchAdvice(row, { chosen: index, userReply: note || null });
  return c.json(result);
}

/**
 * 把选的那一项送给执行者，跟「他定了」同一笔落库（asked.ts ②）。提问还在任务上就是答那道提问；读完之后提问又换了，
 * 答复带着的占用身份对不上，照样落空。提问已经不在任务上（被别的操作撤掉）时，当作用户说的一句话送过去。
 */
async function answerAdvice(c: Context, row: AdviceRow, text: string): Promise<Response> {
  const stale = () => c.json({ error: "这道题已经不在等你选了，刷新后再看", stale: true }, 409);
  const task = (await db.select().from(tasks).where(eq(tasks.id, row.taskId))).at(0);
  if (!task) return c.json({ error: "not found" }, 404);
  if (row.resumeEpoch !== null) return c.json({ error: "这道题还没摆出来，稍等几秒再选" }, 409);
  if (task.question) {
    if (task.question !== adviceQuestionText(row.question!)) return stale();
    return answerTask(c, row.taskId, { answer: text, questionOccurrence: questionOccurrenceOf(task) });
  }
  if (task.archived) return c.json({ error: "任务已归档，先取消归档再选", archived: true }, 409);
  const { flushPendingWhenTurnIdle, pendingMessageRow, publishPendingMessages } = await import("../pending-messages.js");
  const sent = await db.transaction(async (transaction) => {
    const current = (await transaction.select({ question: tasks.question }).from(tasks).where(eq(tasks.id, row.taskId))).at(0);
    if (!current || current.question || !await decideAskedAdvice(transaction, row.taskId, { text, question: null })) return false;
    await transaction.insert(scheduledMessages).values(pendingMessageRow({ taskId: row.taskId, text, ownerUserId: ownerIdOf(actorOf(c)) }));
    return true;
  }, { behavior: "immediate" });
  if (!sent) return stale();
  bus.publish({ type: "task.review", taskId: row.taskId });
  publishPendingMessages(row.taskId);
  flushPendingWhenTurnIdle(row.taskId);
  return c.json({ answered: true, resumed: false, queued: true });
}

/** 用户推翻顾问定的那个结论。看驳回的改判成他说的那一档；其余的把他的话交给执行者去做。 */
export async function overturnAdvice(
  c: Context, taskId: string, adviceId: string,
  input: { note: string | null; resolution: FreeReviewDisputeResolution | null },
): Promise<void> {
  const row = await adviceOn(taskId, adviceId);
  if (row.status !== "decided" || row.decidedBy !== "advisor") throw new Error("这个结论不是顾问定的，没有可推翻的");
  if (row.overturnedAt) throw new Error("已经推翻过了");
  if (await adviceHolds(taskId)) throw new Error(ADVICE_BUSY);
  const task = (await db.select().from(tasks).where(eq(tasks.id, taskId))).at(0);
  if (!task || task.archived) throw new Error("任务不存在或已归档");
  if (row.trigger === "dispute") {
    if (!input.resolution) throw new Error("推翻顾问的裁定要说清改成哪一档：让它接着改，还是这一轮不用改了");
    if (task.status === "running" || task.status === "queued") throw new Error("任务正在跑，等这一轮结束再改判");
    await reruleDispute(row, input.resolution, input.note);
  } else if (!input.note) throw new Error("写一句你希望怎么做：推翻之后执行者照你这句话改");
  const { flushPendingWhenTurnIdle, pendingMessageRow, publishPendingMessages } = await import("../pending-messages.js");
  // 推翻和发给执行者的那句话同一笔：连点两下只有一次算数，话也只有一句。
  await db.transaction(async (transaction) => {
    const overturned = await transaction.update(reviewAdvices).set({ overturnedAt: now(), overturnNote: input.note })
      .where(and(eq(reviewAdvices.id, row.id), isNull(reviewAdvices.overturnedAt))).returning({ id: reviewAdvices.id });
    if (!overturned.length) throw new Error("已经推翻过了");
    if (row.trigger !== "dispute") {
      await transaction.insert(scheduledMessages).values(pendingMessageRow({ taskId, text: overturnPrompt(row, input.note!), ownerUserId: ownerIdOf(actorOf(c)) }));
    }
  }, { behavior: "immediate" });
  bus.publish({ type: "task.review", taskId });
  await noteAdvice(row, "receipt", `你推翻了顾问的判断${input.note ? `：${input.note}` : "。"}`);
  if (row.trigger !== "dispute") {
    publishPendingMessages(taskId);
    flushPendingWhenTurnIdle(taskId);
  }
}

/**
 * 把顾问下的那一档裁定撤掉，按用户的重新裁。整段占着裁定闸：撤掉到重裁之间这条驳回又是「没裁定」，不许按预约
 * 开审的那一路插进来。重裁没成（锚点对不上不算，那是裁完之后的事）就还原，不留一条谁都没裁过的驳回。
 */
async function reruleDispute(row: AdviceRow, resolution: FreeReviewDisputeResolution, note: string | null): Promise<void> {
  const { resolveFreeReviewDispute } = await import("../free-review-dispute.js");
  await withRulingGate(row.taskId, async () => {
    const where = and(eq(freeReviewRounds.runId, row.runId!), eq(freeReviewRounds.round, row.round!));
    const before = (await db.select().from(freeReviewRounds).where(where)).at(0);
    if (!before?.disputeResolution || before.disputeRuledBy !== "advisor") throw new Error("这条驳回现在的裁定不是顾问下的");
    if (before.disputeResolution === resolution) throw new Error("和顾问定的一样，不用改");
    await db.update(freeReviewRounds).set({
      disputeResolution: null, disputeResolvedAt: null, disputeResolutionNote: null, disputeRuledBy: null,
    }).where(where);
    try {
      await resolveFreeReviewDispute(row.taskId, resolution, note, { runId: row.runId!, round: row.round! });
    } catch (error) {
      await db.update(freeReviewRounds).set({
        disputeResolution: before.disputeResolution, disputeResolvedAt: before.disputeResolvedAt,
        disputeResolutionNote: before.disputeResolutionNote, disputeRuledBy: before.disputeRuledBy,
      }).where(and(where, isNull(freeReviewRounds.disputeResolution)));
      throw error;
    }
  });
}

/** 交到执行者手上、顾问定的、还没表过态的那一次（最近一条）。看驳回的也算：审查意见裁过了，顾问给的做法照样可以不认。 */
const awaitingStance = async (taskId: string): Promise<AdviceRow | null> =>
  (await advicesOf(taskId)).filter((row) => row.status === "decided" && row.decidedBy === "advisor"
    && row.handedAt && !row.stance && !row.overturnedAt).at(-1) ?? null;

/** 执行者表态（MCP `respond_advice`）。只认执行者自己的回合。 */
export async function respondAdvice(taskId: string, raw: Record<string, unknown>, caller: { turnToken: string | null }): Promise<{ adviceId: string; stance: string }> {
  const stance = stanceOf(raw);
  const turn = turnIdentity(taskId);
  if (turn?.role !== "single" || (turn.token && turn.token !== caller.turnToken)) throw new Error("只有正在干活的执行者能对顾问的判断表态");
  const row = await awaitingStance(taskId);
  if (!row) throw new Error("现在没有等你表态的顾问判断；接着干活就行");
  const written = await db.update(reviewAdvices).set({
    stance: stance.kind, stanceSummary: stance.summary, stanceReason: stance.reason, stancePlan: stance.plan, stanceAt: now(),
  }).where(and(eq(reviewAdvices.id, row.id), isNull(reviewAdvices.stance))).returning({ id: reviewAdvices.id });
  if (!written.length) throw new Error("已经表过态了，接着干活就行");
  await noteAdvice(row, stance.kind === "adopt" ? "receipt" : "alert", `执行者对顾问的判断：${REVIEW_ADVICE_STANCE_LABELS[stance.kind]}。${stance.summary}`);
  bus.publish({ type: "task.review", taskId });
  return { adviceId: row.id, stance: stance.kind };
}

/**
 * `complete_task` 该不该先挡一下：顾问那一轮不确认完成；执行者还没对顾问的判断表态，提醒一次，第二次放行 ——
 * 缺的是一条记录，不拿它卡住任务。
 */
export async function completionAdviceBlock(taskId: string): Promise<string | null> {
  if (await adviceTurnActive(taskId)) return ADVISOR_ONLY_SUBMITS;
  if (turnRole(taskId) !== "single") return null;
  const row = await awaitingStance(taskId);
  if (!row || row.stanceRemindedAt) return null;
  await patchAdvice(row, { stanceRemindedAt: now() });
  return `你还没有对顾问的判断表态：调 respond_advice(taskId="${taskId}", stance="adopt|partial|reject", …) 说清采纳、部分采纳还是拒绝，再确认完成。`;
}

/**
 * 执行者要开始一轮了：用户定过、它还没听说的，把来龙去脉拼到提示末尾 —— 顾问的话执行者的会话里没有。上一次附过、
 * 那一轮却没正常结束的，再附一次。
 *
 * 多半在这之前就定了（答复认领提问的那一笔，asked.ts ②）。这里才见到的是用户没点选项、直接打的一句：题还摆着、
 * 被这句顶掉（`superseded`），或者题已经被撤掉。那一句要等执行者确实收下才算数，记账交回给收下那一刻（`decide`）；
 * 被拒收的，题照样等着他。
 */
export async function noteUserTurn(task: TaskRow, text: string, turn: { fromUser: boolean; superseded: boolean }): Promise<{
  note: string; decide?: (transaction: ConclusionTransaction) => Promise<unknown>;
}> {
  const rows = (await advicesOf(task.id)).filter((row) => row.trigger !== "dispute");
  const noteOf = (row: AdviceRow) => userDecisionNote(row, rows.find((item) => item.id === row.previousId) ?? null, text);
  const waiting = rows.filter((row) => row.status === "awaiting_user" && row.question && row.resumeEpoch === null).at(-1);
  if (waiting && turn.fromUser && (!task.question || (turn.superseded && task.question === adviceQuestionText(waiting.question!)))) {
    const decided = { ...waiting, ...decisionIn(waiting.question!, text) };
    await dropFollowUpReview(decided);
    return { note: noteOf(decided), decide: (transaction) => decideAskedAdvice(transaction, task.id, { text, question: task.question, told: true }) };
  }
  const pending = rows.filter((row) => row.briefPending).at(-1);
  // 修复交接里已经写着他选了什么，不再说第二遍。
  if (!pending || decisionTold(pending, text)) return { note: "" };
  await db.update(reviewAdvices).set({ handedAt: now() })
    .where(and(eq(reviewAdvices.taskId, task.id), eq(reviewAdvices.briefPending, true), isNull(reviewAdvices.handedAt)));
  await dropFollowUpReview(pending);
  return { note: noteOf(pending) };
}

/** 选了到此为止：自动预约上的复审也一并作罢（他自己手存的预约不动，同驳回那一路）。 */
async function dropFollowUpReview(row: Pick<AdviceRow, "taskId" | "question" | "chosen">): Promise<void> {
  if (row.chosen === null || !row.question!.choices[row.chosen - 1]?.stop) return;
  const reservation = await readFreeReviewReservation(row.taskId);
  if (reservation?.armed && reservation.source === "follow_up") await consumeFreeReviewReservation(row.taskId, reservation);
}

/** 用户的一句话被正在跑的那一轮当场收下了（原生引导，不另起回合）：同样算他定了，来龙去脉下一轮再附。 */
export async function noteSteeredReply(taskId: string, text: string): Promise<void> {
  if (await db.transaction((transaction) => decideAskedAdvice(transaction, taskId, { text, question: null }), { behavior: "immediate" })) {
    bus.publish({ type: "task.review", taskId });
  }
}

/** 执行者一轮收完：这一轮带上的来龙去脉算交到了（跑着的时候用户才定的，留给下一轮）；这一轮里驳回过审查、又设了顾问的，现在去问。 */
export async function adviceAfterExecutorTurn(taskId: string, role: string, turnOk: boolean): Promise<void> {
  if (role !== "single" || turnRole(taskId) === "side") return;
  if (turnOk) {
    await db.update(reviewAdvices).set({ briefPending: false })
      .where(and(eq(reviewAdvices.taskId, taskId), eq(reviewAdvices.briefPending, true), isNotNull(reviewAdvices.handedAt)));
  }
  await askAboutDispute(taskId, turnOk);
}
