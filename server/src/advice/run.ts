// 顾问的一次询问从起跑到收尾。
//
//   建记录（breaker.ts 熔断时 / 执行者驳回时 / 用户手动请）→ 截材料、起一个**新会话的只读旁路回合** →
//   `submit_advice` 交卷（只落库）→ 回合结算时按卷子定去向（decide.ts）→ 接下来那一笔（发修复、记裁定、把选择题
//   摆给用户）办掉。
//
// 几条不变量：
// ① 推进只在结算里做，交卷只落库（同 talk/segments.ts ③）：回合还没放锁就推进，下一轮起不来。
// ② **没问出判断就不往下修**：问它正是因为照着报告改已经不收敛了，起不来、超时、没交卷、服务重启时回合没了，都收成
//    failed、写明真实原因，停下来等用户：再请一次（接着原来那一次问，问出来照样自动往下走），或者点「按意见修复」。
//    被人按停的也一样，交过卷的也不照办 —— 按停的意思不是「那就直接改吧」。停没停在
//    收尾时一次定死（runs.ts `closeStop`）：之前接下的停止都算数，之后的停止如实答「停不住」，没有「答应了停、却照旧
//    往下走」的空当。接下的停止还在答复之前写进记录（`noteAdviceStop`），这中间服务断了也认得；老版本留下的、说不清
//    停没停的，交上来的卷子不照办。
// ③ 「接下来那一笔」是持久的（`resume_epoch`）：收尾那一笔事务里记下欠着，办之前认领，重启后照着补办。它只对
//    那一刻的方向世代有效，任务起过别的回合就自动作废，不需要谁去清。
// ④ 全程不依赖顾问的会话被谁续：角色是 `advisor`，挑会话按角色认（turn-session-pick.ts），谁都接不到它。
import type { AgentType } from "@navi/shared";
import type { ReviewAdviceTrigger } from "@navi/shared/review-advice";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { bus } from "../bus.js";
import { CONFLICT_QUEUED, conflictHandoffQueued } from "../conflict-ledger.js";
import { db } from "../db/index.js";
import { freeReviewRounds, reviewAdvices, sessions, tasks } from "../db/schema.js";
import { readExitCode } from "../executors/detached-child.js";
import { releaseFreeWorkflowAction, tryAcquireFreeWorkflowAction } from "../free-workflow-lock.js";
import { handoffBlockReason } from "../handoff-guard.js";
import { claimOwnTurnWhenReady as claimOwnTurn, closeStop, continueWhenIdle, isCanceling, isTurnClaimed, releaseTurn, stopTask, turnIdentity } from "../runs.js";
import type { TurnEnding } from "../settle-status.js";
import { id, now } from "../util.js";
import { concludeAdvice, deliverOwed, dropOwed } from "./decide.js";
import { submittedAdviceOf } from "./input.js";
import { dropMaterials, snapshotMaterials } from "./materials.js";
import { advisorPrompt } from "./prompts.js";
import { advisorOf } from "./settings.js";
import { adviceById, adviceHolds, adviceRetryable, advicesOf, adviceValues, askForRuling, epochOf, moveAdvice, noteAdvice, patchAdvice, runningAdvice, unlaunchedDispute, type AdvicePatch, type AdviceRow } from "./store.js";

type TaskRow = typeof tasks.$inferSelect;

/** 一次询问最长等多久。看材料、读代码、写判断，正常十来分钟；过了这个数多半是卡住了。 */
export const ADVICE_TIMEOUT_MS = 30 * 60_000;

const STOPPED = "被停下了";

const SUBMITTED_BUT_LINGERING = "交卷之后迟迟没有结束，回合由 Navi 停下";

/** 顾问那一轮在回合锁上的身份：起跑时是旁路，服务重启接回来的那一次按会话的角色记。 */
const advisorTurn = (role: string | undefined): boolean => role === "side" || role === "advisor";

const timers = new Map<string, NodeJS.Timeout>();

/** 到点由我们停下、还没结算的那几次，和为什么停。库里的 `endedNote` 是同一件事，留给重启之后看。 */
const overdue = new Map<string, string>();

export const taskRow = async (taskId: string): Promise<TaskRow | null> =>
  (await db.select().from(tasks).where(eq(tasks.id, taskId))).at(0) ?? null;

async function roundRow(row: AdviceRow) {
  if (!row.runId || row.round === null) return null;
  return (await db.select().from(freeReviewRounds)
    .where(and(eq(freeReviewRounds.runId, row.runId), eq(freeReviewRounds.round, row.round)))).at(0) ?? null;
}

/**
 * 起顾问的回合。准备材料、写库、派发任何一步出错，都按「这次没问成」收，不留一条没人接的在跑记录。`byUser` = 用户按的：
 * 熔断那一种接着再问时，会话里也要有一句。
 */
export async function launchAdvice(row: AdviceRow, byUser = false): Promise<void> {
  if (row.status !== "running" || row.launchedAt) return;
  try {
    const task = await taskRow(row.taskId);
    if (!task) return;
    const materials = await snapshotMaterials(task, row);
    const prompt = advisorPrompt({ row, materials, canDefer: !!(await roundRow(row))?.disputeDeferReason?.trim() });
    const at = now();
    const deadlineAt = new Date(Date.now() + ADVICE_TIMEOUT_MS).toISOString();
    const sessionId = id();
    const launched = await moveAdvice(row.id, "running", { launchedAt: at, deadlineAt, sessionId });
    if (!launched) return;
    // 熔断那一次由审查结论那条旁注一起说（breaker.ts `breakerStopText`）。
    if (row.trigger !== "breaker" || byUser) await noteAdvice(launched, "receipt", row.trigger === "dispute" ? `执行者不认这一轮审查意见，先请顾问（${row.agentType}）看一眼。`
        : `已请顾问（${row.agentType}）看这条任务的方向。`);
    armDeadline(launched);
    continueWhenIdle(row.taskId, prompt, {
      system: "run", sideTurn: true, advisorTurn: { sessionId }, freshSession: true, withholdPeerNotice: true,
      agent: row.agentType as AgentType, executorId: row.executorId, model: row.model, reasoningEffort: row.reasoningEffort,
    }, (error, failure) => failAdvice(row.id, failure === "superseded" ? error : `没能起跑（${error}）`,
      failure === "superseded" ? "superseded" : failure === "withdrawn" ? "stopped" : "failed"),
    undefined, async () => {
      const [fresh, epoch] = await Promise.all([adviceById(row.id), epochOf(row.taskId)]);
      // 还在等前一轮收完的时候就被停下了：不起了。
      if (fresh?.endedNote === STOPPED) await failAdvice(row.id, STOPPED, "stopped");
      if (fresh?.status !== "running" || fresh.endedNote === STOPPED) return "这一次询问已经收掉了";
      return epoch === row.epoch ? null : "还没轮到顾问，任务已经换了方向";
    });
  } catch (error) {
    console.error(`[navi] 顾问没能起跑 task=${row.taskId}:`, error);
    await failAdvice(row.id, `没能起跑（${error instanceof Error ? error.message : String(error)}）`);
  }
}

function clearDeadline(adviceId: string): void {
  clearTimeout(timers.get(adviceId));
  timers.delete(adviceId);
}

function armDeadline(row: AdviceRow, delay?: number): void {
  if (!row.deadlineAt) return;
  clearDeadline(row.id);
  const timer = setTimeout(() => { void expireAdvice(row.id).catch((error) => console.error(`[navi] 顾问超时没收掉 ${row.id}:`, error)); },
    delay ?? Math.max(0, new Date(row.deadlineAt).getTime() - Date.now()));
  timer.unref();
  timers.set(row.id, timer);
}

/**
 * 到点还没收尾：停它的回合，由结算照记下的原因收；没有回合可停就当场收。原因跟停的那一下同步记，结算才分得清是到点
 * 停的还是用户按的停；已经在停、在收尾的不去抢，等它自己结算。
 */
export async function expireAdvice(adviceId: string): Promise<void> {
  const row = await adviceById(adviceId);
  if (row?.status !== "running") return;
  // 卷子已经交了、只是迟迟不收尾：停掉回合，照它交的办（结算那一头也这么判）。
  const reason = row.submission ? null : `超过 ${Math.round(ADVICE_TIMEOUT_MS / 60_000)} 分钟没有交卷，已经停下`;
  if (row.launchedAt && advisorTurn(turnIdentity(row.taskId)?.role)) {
    if (isCanceling(row.taskId) || !stopTask(row.taskId, "canceled")) return armDeadline(row, 60_000);
    // 到点这一停就是它的结局：封上，后面再按的停止不会跟这一下混成一个。
    closeStop(row.taskId);
    if (row.endedNote === STOPPED) return;
    const endedNote = reason ?? SUBMITTED_BUT_LINGERING;
    overdue.set(row.id, endedNote);
    await moveAdvice(row.id, "running", { endedNote });
    return;
  }
  await closeAbandoned(row, reason ?? "它的回合已经不在了");
}

/**
 * 停止接下了（`at` 那一刻按的）、还没答复：先把这件事写进正在问的那一次。写完才答「停下了」，这之后服务断了，重启对账
 * 也不会照卷子办。按停之后才问出去的那一次不是他停的，不动。
 */
export async function noteAdviceStop(taskId: string, at: string): Promise<void> {
  const row = await runningAdvice(taskId);
  if (row?.launchedAt && row.launchedAt <= at) await moveAdvice(row.id, "running", { endedNote: STOPPED });
}

/** 停止接不下时，是不是因为前一下已经停住了它（连着按两下）：那就还是「停下了」。 */
export async function adviceStopTaken(taskId: string): Promise<boolean> {
  const last = (await advicesOf(taskId)).at(-1);
  return last?.status === "stopped" || (last?.status === "running" && last.endedNote === STOPPED);
}

/** 停止接不下（`stopClosed`）时怎么说。 */
export const ADVICE_STOP_CLOSED = "顾问这一轮已经结束、正在收尾，这一下没有停住什么。它接下来要是开始修改，再按一次停止";

/** 顾问的一次询问收掉（不再有回合归它）。只有还在跑的那一条收得掉；收掉了交回新的那一行。 */
export async function closeAdvice(row: Pick<AdviceRow, "id" | "taskId">, patch: AdvicePatch): Promise<AdviceRow | null> {
  const closed = await moveAdvice(row.id, "running", patch);
  if (!closed) return null;
  clearDeadline(row.id);
  overdue.delete(row.id);
  await dropMaterials(row.taskId, row.id);
  return closed;
}

/** 没问成：停下来等用户，不自动开修。记下收掉那一刻的方向世代，再请一次时认得出这中间任务动没动过（`requestAdvice`）。 */
export async function failAdvice(adviceId: string, reason: string, status: "failed" | "stopped" | "superseded" = "failed"): Promise<void> {
  const row = await adviceById(adviceId);
  if (!row || row.status !== "running") return;
  const closed = await closeAdvice(row, {
    status, endedNote: reason, finishedAt: now(), epoch: await epochOf(row.taskId) ?? row.epoch,
  });
  if (!closed) return;
  const what = `顾问这次没有给出判断：${reason}。`;
  if (row.trigger === "dispute") {
    if (status !== "superseded") await askForRuling(row, what);
  } else {
    await noteAdvice(row, "alert", what + (status !== "superseded" && row.repairAfter ? "修复没有自动开始；要接着改就点「按意见修复」，也可以再请顾问看一次。"
      : row.trigger === "manual" ? "可以再请一次。" : ""));
  }
  await deliverOwed(closed);
}

/** 交卷（MCP `submit_advice`）。认的是**此刻这一回合**：旁路回合、令牌对得上，而这条任务上正好有一次在问。 */
export async function submitAdvice(taskId: string, raw: Record<string, unknown>, caller: { turnToken: string | null }): Promise<{ adviceId: string; conclusion: string }> {
  const row = await runningAdvice(taskId);
  const turn = turnIdentity(taskId);
  const ours = advisorTurn(turn?.role) && !!turn?.token && turn.token === caller.turnToken;
  if (!row?.launchedAt || !ours) throw new Error("当前这一回合不是顾问的回合，交卷没有写入");
  const { conclusion, submission, question } = submittedAdviceOf(raw, {
    dispute: row.trigger === "dispute", canDefer: !!(await roundRow(row))?.disputeDeferReason?.trim(),
  });
  // 回合结束之前可以改了再交，以最后一次为准：推进在结算里，此刻还没有人用过它。
  if (!await moveAdvice(row.id, "running", { conclusion, submission, question, submittedAt: now() })) throw new Error("这一次询问已经收掉了，交卷没有写入");
  return { adviceId: row.id, conclusion };
}

/** 顾问回合结束时的结算。true = 这一回合归顾问，别的结算都不要再走（它不是任务的执行，也不是审查）。 */
export async function settleAdviceTurn(taskId: string, role: string, ending?: TurnEnding): Promise<boolean> {
  if (role !== "advisor") return false;
  // 收尾那一头已经封过口，这里拿到的是同一个定论；没封过的（没走那条收尾路）就在这一刻封，赶在下面任何一步之前。
  const stopped = closeStop(taskId) ?? ending?.stopped ?? null;
  let row = await runningAdvice(taskId);
  if (!row?.launchedAt) return true;
  const sessionId = ending?.sessionId ?? null;
  if (row.sessionId && sessionId && row.sessionId !== sessionId) return true; // 收尾的不是它的回合
  // 老版本起跑的那一次没记会话：此刻收尾的就是它，补上，会话里它说的话才归得到这一次。
  if (!row.sessionId && sessionId) row = await moveAdvice(row.id, "running", { sessionId });
  if (!row) return true;
  // 按停优先于已经交了卷：停下的意思不是「照它说的接着改」（同讨论、辩论的那一段）。卷子留在记录里看得到。
  if (row.endedNote === STOPPED || (stopped && !overdue.has(row.id))) {
    await failAdvice(row.id, STOPPED, "stopped");
    return true;
  }
  // 到点由我们停的（`expireAdvice`），不是用户按的停。
  const expired = overdue.get(row.id) ?? row.endedNote;
  if (expired) {
    if (row.submission) await concludeAdvice(row);
    else await failAdvice(row.id, expired);
    return true;
  }
  if (!ending) await failAdvice(row.id, "确认不了它的回合是不是被停下的，就没有往下走", "stopped");
  else if (row.submission) await concludeAdvice(row);
  else if (!sessionId) await failAdvice(row.id, `回合没能起来${ending.broke ? `（${ending.broke}）` : ""}`);
  else await failAdvice(row.id, ending.broke ?? "说完了却没有交卷");
  return true;
}

/**
 * 回合没了、又没有收尾的那一方可问（重启对账、到点时已经没有回合）：库里的记录说不说得清它停没停。会话收过尾就看
 * 那一笔；没收尾的，进程留下的退出码是 0 = 自己跑完的（被停的写不出 0）；其余（没有关联、会话找不到、没有退出码）
 * 都是说不清。
 */
async function recordedEnding(row: AdviceRow): Promise<"stopped" | "ran_out" | "unknown"> {
  if (row.endedNote === STOPPED) return "stopped";
  // 到点由我们停的，起停的原因已经写下了。
  if (row.endedNote) return "ran_out";
  const session = row.sessionId ? (await db.select({ stoppedAs: sessions.stoppedAs, endedAt: sessions.endedAt, rc: sessions.agentRcPath })
    .from(sessions).where(eq(sessions.id, row.sessionId))).at(0) : undefined;
  if (session?.stoppedAs) return "stopped";
  return session?.endedAt || (session?.rc && readExitCode(session.rc) === 0) ? "ran_out" : "unknown";
}

/** 没有回合会来结算的那一次，按库里的记录收：交了卷、又说得清是自己跑完的才照办；没交卷就是没问成，`gone` 说为什么。 */
async function closeAbandoned(row: AdviceRow, gone: string): Promise<void> {
  const how = await recordedEnding(row);
  if (how === "stopped") await failAdvice(row.id, STOPPED, "stopped");
  else if (!row.submission) await failAdvice(row.id, gone);
  else if (how === "ran_out") await concludeAdvice(row);
  else await failAdvice(row.id, `${gone}，确认不了是不是被停下的，就没有往下走`, "stopped");
}

/** 执行者的一轮正常收完之后：它这一轮里驳回过审查意见、又设了顾问的，现在去问。 */
export async function askAboutDispute(taskId: string, turnOk: boolean): Promise<void> {
  const row = await unlaunchedDispute(taskId);
  if (!row) return;
  const [task, round] = await Promise.all([taskRow(taskId), roundRow(row)]);
  if (!turnOk) await failAdvice(row.id, "执行者这一轮没有正常结束，就没有去问", "stopped");
  else if (!task || task.question || task.resumePrompt) await failAdvice(row.id, "执行者还停在别处等着，就没有去问");
  else if (!round || round.disputeResolution || round.disputeSupersededAt) await failAdvice(row.id, "这条驳回已经不在等裁定了", "superseded");
  else await launchAdvice(row);
}

/** 执行者刚驳回：设了顾问就先记一条「要问」，等它这一轮收尾再起。交回要不要等顾问。 */
export async function openDisputeAdvice(task: TaskRow, round: { runId: string; round: number; canceledAuto: boolean }): Promise<boolean> {
  const advisor = await advisorOf(task);
  if (!advisor) return false;
  await db.insert(reviewAdvices).values(adviceValues({
    taskId: task.id, trigger: "dispute", status: "running", epoch: task.directionEpoch, runId: round.runId, round: round.round, repairAfter: round.canceledAuto,
    agentType: advisor.agentType, executorId: advisor.executorId, model: advisor.model, reasoningEffort: advisor.reasoningEffort,
  }));
  return true;
}

/** 能不能在这条任务上手动请顾问；不能就说为什么。 */
export function adviceBlocker(task: TaskRow): string | null {
  if (task.mode !== "single" || task.parentId || task.reviewOf || task.workflowMode !== "free") return "只有自由工作流的普通任务能请顾问";
  if (task.archived) return "归档任务不能请顾问";
  const handedOff = handoffBlockReason(task.handoff);
  if (handedOff) return handedOff;
  if (task.status === "backlog") return "任务还没跑过，没有可看的";
  if (task.status === "running" || task.status === "queued") return "任务正在跑，这一轮结束后再请顾问";
  if (task.question || task.resumePrompt) return "任务正等着答复或续跑，处理完再请顾问";
  return null;
}

/**
 * 用户手动请顾问看方向：审查通过了、用户却还是不满意时不会熔断，只有这个入口。占位身份 dispatch，跟派审、讨论
 * 同级的原子互斥。最近一轮挂着还没裁定的驳回时，看的就是那条驳回。
 *
 * 上一次没问成、之后任务一轮都没跑过的，这一次就是接着它问：为什么问、看哪几条谱系、问完要不要自己发修复都照它的，
 * 问出来以后跟第一次就问成了一样往下走。`userNote` 不给 = 上次写的话接着用；给了（空的也算）就以这次的为准。
 */
export async function requestAdvice(taskId: string, userNote?: string | null): Promise<{ adviceId: string }> {
  const hold = await claimOwnTurn(taskId, "dispatch");
  if (!hold) throw new Error("任务回合正在进行，结束后再请顾问");
  try {
    if (!tryAcquireFreeWorkflowAction(taskId)) throw new Error("这条任务上正有别的操作在进行");
    try {
      if (await conflictHandoffQueued(taskId)) throw new Error(CONFLICT_QUEUED);
      const task = await taskRow(taskId);
      if (!task) throw new Error("任务不存在");
      const blocked = adviceBlocker(task);
      if (blocked) throw new Error(blocked);
      const advisor = await advisorOf(task);
      if (!advisor) throw new Error("还没有设顾问，先在设置里选一个执行器来当");
      if (await adviceHolds(taskId)) throw new Error("顾问已经在看这条任务了");
      const [{ activeDebateOf }, { discussionHolds }, { latestWorkspaceRun, reviewingRun }, { openDisputeOf }, { roundLineages }] = await Promise.all([
        import("../free-review-debate.js"), import("../discussion.js"), import("../free-review-round.js"),
        import("../free-review-dispute.js"), import("../review-recurrence.js"),
      ]);
      if (await activeDebateOf(taskId)) throw new Error("审查意见辩论正在进行，说完再请顾问");
      if (await discussionHolds(taskId)) throw new Error("这条任务上正在讨论，说完再请顾问");
      if (await reviewingRun(taskId)) throw new Error("审查正在进行，审完再请顾问");
      const dispute = await openDisputeOf(taskId);
      const latest = dispute ? null : await latestWorkspaceRun(taskId);
      const target = dispute ? { runId: dispute.run.id, round: dispute.round.round } : latest ? { runId: latest.id, round: latest.currentRound } : null;
      const rows = await advicesOf(taskId);
      const last = rows.at(-1);
      const retried = last && adviceRetryable(last, rows, task.directionEpoch) && last.runId === (target?.runId ?? null)
        && last.round === (target?.round ?? null) && (last.trigger === "dispute") === !!dispute ? last : null;
      const lineages = retried ? retried.lineages : dispute || !target ? [] : [...new Set((await roundLineages(taskId, target.runId, target.round)).map((step) => step.root))];
      const row = adviceValues({
        id: id(), taskId, trigger: retried ? retried.trigger as ReviewAdviceTrigger : dispute ? "dispute" : "manual",
        repairAfter: retried?.repairAfter ?? false, status: "running", epoch: task.directionEpoch, userNote: userNote === undefined ? retried?.userNote ?? null : userNote, lineages,
        runId: target?.runId ?? null, round: target?.round ?? null,
        agentType: advisor.agentType, executorId: advisor.executorId, model: advisor.model, reasoningEffort: advisor.reasoningEffort,
      });
      await db.insert(reviewAdvices).values(row);
      bus.publish({ type: "task.review", taskId });
      await launchAdvice((await adviceById(row.id))!, true);
      return { adviceId: row.id };
    } finally {
      releaseFreeWorkflowAction(taskId);
    }
  } finally {
    releaseTurn(taskId, hold);
  }
}

/**
 * 启动对账（排在 reattach 之后）：接回来的顾问回合重新计时；死在半路的按库里的记录收（`closeAbandoned`）；
 * 收完了、接下来那一笔还欠着的补办。
 */
export async function reconcileAdvices(): Promise<void> {
  const rows = await db.select().from(reviewAdvices).where(eq(reviewAdvices.status, "running"));
  const owing = await db.select().from(reviewAdvices).where(and(
    isNotNull(reviewAdvices.resumeEpoch), inArray(reviewAdvices.status, ["decided", "failed", "awaiting_user"]),
  ));
  for (const row of [...rows, ...owing]) {
    try {
      const task = await taskRow(row.taskId);
      if (!task) {
        await db.delete(reviewAdvices).where(eq(reviewAdvices.id, row.id));
        continue;
      }
      if (task.status === "running" || task.status === "queued" || isTurnClaimed(task.id)) {
        if (row.status === "running" && row.launchedAt) armDeadline(row);
        // 重启前答应过停下、它却还活着接了回来：接着停。
        if (row.status === "running" && row.endedNote === STOPPED && advisorTurn(turnIdentity(task.id)?.role)) stopTask(task.id);
        continue;
      }
      if (row.status === "failed") {
        // 老版本没问成也欠着一笔修复：不再替用户开修，收成停下来等他；欠着的那一刻的世代记上，再请一次接得上。
        if (row.resumeEpoch === task.directionEpoch) {
          await patchAdvice(row, { epoch: task.directionEpoch });
          await dropOwed(row, "顾问没有给出判断");
        }
      } else if (row.status !== "running") {
        // 等着摆题的不看世代：任务已经换了方向的，由摆题那一步收掉，不留一道永远等不到人的题。
        if (row.resumeEpoch === task.directionEpoch || row.status === "awaiting_user") await deliverOwed(row);
      } else if (!row.launchedAt && row.trigger !== "dispute" && task.directionEpoch === row.epoch) await launchAdvice(row);
      else if (task.directionEpoch > row.epoch + 1) await failAdvice(row.id, "服务重启之后，任务已经换了方向", "superseded");
      else await closeAbandoned(row, "服务重启时它的回合已经不在了");
    } catch (error) {
      console.error(`[navi] 顾问记录对账失败 ${row.id}:`, error);
    }
  }
}
