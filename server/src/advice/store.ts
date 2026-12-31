// 顾问记录（review_advices）的读写原语：谁占着任务、问过哪几条谱系、收尾的 CAS、对外的视图。
// 流程在 run.ts（起跑与收尾）、decide.ts（结论交给谁定）、breaker.ts（熔断那一刻要不要问）。
import type { AgentType, FreeReviewDisputeResolution } from "@navi/shared";
import type {
  ReviewAdvice, ReviewAdviceAftermath, ReviewAdviceConclusion, ReviewAdviceStanceKind, ReviewAdviceStatus, ReviewAdviceTrigger,
} from "@navi/shared/review-advice";
import { and, asc, eq, inArray, isNull, ne, or } from "drizzle-orm";
import { bus } from "../bus.js";
import { db } from "../db/index.js";
import { freeReviewRounds, reviewAdvices, tasks } from "../db/schema.js";
import { lineageSteps, recurrenceKey, taskLineageRounds, type LineageRound } from "../review-recurrence.js";
import { appendTaskTimeline, noticeLine } from "../task-timeline.js";
import { id, now } from "../util.js";

export type AdviceRow = typeof reviewAdvices.$inferSelect;
export type AdvicePatch = Partial<typeof reviewAdvices.$inferInsert>;

/** 占着的判据（要连着 tasks 一起查）；整批查的那一份在 aside-turns.ts。 */
export const adviceHolding = or(eq(reviewAdvices.status, "running"), eq(reviewAdvices.resumeEpoch, tasks.directionEpoch));

/**
 * 这条任务此刻是不是归顾问这条支线：正在问，或者问完了、接下来那一笔（发修复、记裁定、把选择题摆给用户）还没
 * 办。期间用户的话排着、派审辩论裁定都等它 —— 跟讨论同一个道理（discussion.ts）：两个回合之间任务看起来是空的，
 * 插进来的那一轮会让接下来那一笔失去依据。
 */
export async function adviceHolds(taskId: string): Promise<boolean> {
  return (await db.select({ id: reviewAdvices.id }).from(reviewAdvices)
    .innerJoin(tasks, eq(tasks.id, reviewAdvices.taskId))
    .where(and(eq(reviewAdvices.taskId, taskId), adviceHolding)).limit(1)).length > 0;
}

export const ADVISOR_ONLY_SUBMITS = "这一回合是来给判断的：只调 submit_advice 交卷，不提问、不暂停、也不确认完成";

export const ADVICE_BUSY = "顾问正在看这条任务的方向，等它看完再操作";

export const ADVICE_UNDECIDED = "顾问把这件事交给你定了，还没有选；先选一个，执行者照你选的改";

/** 有一道顾问的选择题还等着用户：定下来之前不按报告开修。看驳回的那种本来就走裁定，不算。 */
export async function adviceUndecided(taskId: string): Promise<boolean> {
  return (await db.select({ id: reviewAdvices.id }).from(reviewAdvices).where(and(
    eq(reviewAdvices.taskId, taskId), eq(reviewAdvices.status, "awaiting_user"), ne(reviewAdvices.trigger, "dispute"),
  )).limit(1)).length > 0;
}

/** 顾问自己的回合正在跑（或已经交出去了）：它只交卷，不提问、不确认完成。 */
export async function adviceTurnActive(taskId: string): Promise<boolean> {
  return !!(await runningAdvice(taskId))?.launchedAt;
}

export async function runningAdvice(taskId: string): Promise<AdviceRow | null> {
  return (await db.select().from(reviewAdvices)
    .where(and(eq(reviewAdvices.taskId, taskId), eq(reviewAdvices.status, "running")))
    .orderBy(asc(reviewAdvices.createdAt)).limit(1)).at(0) ?? null;
}

export async function adviceById(adviceId: string): Promise<AdviceRow | null> {
  return (await db.select().from(reviewAdvices).where(eq(reviewAdvices.id, adviceId))).at(0) ?? null;
}

export async function advicesOf(taskId: string): Promise<AdviceRow[]> {
  return db.select().from(reviewAdvices).where(eq(reviewAdvices.taskId, taskId)).orderBy(asc(reviewAdvices.createdAt), asc(reviewAdvices.id));
}

export const adviceValues = (input: Pick<AdviceRow, "taskId" | "epoch"> & { trigger: ReviewAdviceTrigger; status: ReviewAdviceStatus }
  & AdvicePatch): typeof reviewAdvices.$inferInsert => ({ lineages: [], createdAt: now(), ...input, id: input.id ?? id() });

/** 只有还停在 `from` 那一档的才改得动（两条收尾路同时到时只有一条算数）；改到了就交回新的那一行。 */
export async function moveAdvice(adviceId: string, from: ReviewAdviceStatus, patch: AdvicePatch): Promise<AdviceRow | null> {
  const row = (await db.update(reviewAdvices).set(patch)
    .where(and(eq(reviewAdvices.id, adviceId), eq(reviewAdvices.status, from))).returning()).at(0) ?? null;
  if (row) bus.publish({ type: "task.review", taskId: row.taskId });
  return row;
}

export async function patchAdvice(row: Pick<AdviceRow, "id" | "taskId">, patch: AdvicePatch): Promise<void> {
  await db.update(reviewAdvices).set(patch).where(eq(reviewAdvices.id, row.id));
  bus.publish({ type: "task.review", taskId: row.taskId });
}

/** 把「接下来那一笔」认领掉：只有还挂着的那一次交得出去，重复的调用空手而回。 */
export async function takeOwed(row: AdviceRow): Promise<boolean> {
  if (row.resumeEpoch === null) return false;
  const taken = await db.update(reviewAdvices).set({ resumeEpoch: null })
    .where(and(eq(reviewAdvices.id, row.id), eq(reviewAdvices.resumeEpoch, row.resumeEpoch))).returning({ id: reviewAdvices.id });
  // 占着的那一段到此为止：列表上跟着它收起来的（冲突标记）要回来，得有人推一份新的。
  if (taken.length) bus.publish({ type: "task.review", taskId: row.taskId });
  return taken.length > 0;
}

export async function epochOf(taskId: string): Promise<number | null> {
  return (await db.select({ epoch: tasks.directionEpoch }).from(tasks).where(eq(tasks.id, taskId))).at(0)?.epoch ?? null;
}

/** 顾问那几步在会话里的旁注，都带着是哪一次。`receipt` 平时收着，`alert` 留在明面上。 */
export async function noteAdvice(row: Pick<AdviceRow, "id" | "taskId" | "sessionId">, kind: "receipt" | "alert", text: string): Promise<void> {
  await appendTaskTimeline(row.taskId, noticeLine({ kind, adviceId: row.id, ...(row.sessionId ? { advisorSession: row.sessionId } : {}) }, text));
}

/**
 * 看驳回的那一次没有定下来（要用户定、判断不了、没问成）：在会话里请用户裁定。跟执行者驳回那一条同一种旁注、
 * 同一个收尾 —— 前端靠它挂「去裁定」（free-review-dispute.ts `disputeTimelineNote`）。
 */
export async function askForRuling(row: Pick<AdviceRow, "id" | "taskId" | "runId" | "round">, text: string): Promise<void> {
  await appendTaskTimeline(row.taskId, noticeLine({ kind: "review.dispute", round: row.round ?? 1, ...(row.runId ? { runId: row.runId } : {}), adviceId: row.id },
    `${text}\n现在由你裁定：让它接着改 / 这一轮不用改了；拿不准就先让双方辩一轮。`));
}

/** 给出过结论、随后定下来（或正等用户定）的那些：再熔断时不再问，要带着它去找用户。 */
export const answered = (row: AdviceRow): boolean =>
  row.trigger !== "recurred" && !!row.conclusion && (row.status === "decided" || row.status === "awaiting_user");

/** 此刻作数的那个决定（或者正等用户定的那一道）：最近一次有人定、要人定的。没问成的、判断不了的没有定什么，取代不了它前面那一个。 */
export const standingDecision = (rows: readonly AdviceRow[]): AdviceRow | null =>
  rows.filter((row) => row.status === "awaiting_user" || (row.status === "decided" && !!row.decidedBy)).at(-1) ?? null;

/** 再请一次是不是接着这一次问：最近一次没问成、收掉以后任务一轮都没跑过（每起一轮方向世代都会变）。 */
export const adviceRetryable = (row: AdviceRow, rows: readonly AdviceRow[], epoch: number | null): boolean =>
  (row.status === "failed" || row.status === "stopped") && row.epoch === epoch && rows.at(-1)?.id === row.id;

export const adviceOverturnable = (row: AdviceRow, rows: readonly AdviceRow[]): boolean =>
  row.decidedBy === "advisor" && !row.overturnedAt && standingDecision(rows)?.id === row.id;

/**
 * 问过这几条谱系的那几次（自动问和用户手动请都算）。只有问出判断、而且作了数的才算问过；没问成、被停下、作废的都不算，
 * 下次熔断照样要问。
 */
export function askedAbout(rows: readonly AdviceRow[], lineages: readonly string[]): AdviceRow[] {
  return rows.filter((row) => (row.trigger === "breaker" || row.trigger === "manual") && answered(row) && row.lineages.some((root) => lineages.includes(root)));
}

/**
 * 顾问之后第一轮有结论的审查给了什么，拿来看顾问准不准。现算：审查轮次本来就在库里，另存一份只会对不上。
 * 「又被报了」= 那几条谱系在这一轮里还在往下接；没记谱系的（手动请、驳回）看那一轮里有没有哪条接着它看过的那一轮。
 */
export function aftermathOf(row: AdviceRow, rounds: readonly (LineageRound & { runId: string; round: number })[]): ReviewAdviceAftermath | null {
  if (!row.conclusion || !row.runId || row.round === null) return null;
  const at = rounds.findIndex((item) => item.key === recurrenceKey(row.runId!, row.round!));
  if (at < 0) return null;
  const next = rounds.slice(at + 1).find((item) => item.conclusion === "verified" || item.conclusion === "verify_failed");
  if (!next) return null;
  const steps = lineageSteps(rounds).get(next.key) ?? [];
  const source = `${rounds[at]!.refBase}.`;
  return {
    runId: next.runId, round: next.round, conclusion: next.conclusion as ReviewAdviceAftermath["conclusion"],
    recurred: row.lineages.length ? steps.some((step) => row.lineages.includes(step.root))
      : next.carries.some((carry) => carry.from.startsWith(source)),
  };
}

const keyParts = (key: string) => {
  const at = key.lastIndexOf(":");
  return { runId: key.slice(0, at), round: Number(key.slice(at + 1)) };
};

export async function adviceViews(rows: readonly AdviceRow[]): Promise<ReviewAdvice[]> {
  if (!rows.length) return [];
  const taskIds = [...new Set(rows.map((row) => row.taskId))];
  const siblings = new Map(await Promise.all(taskIds.map(async (taskId) => [taskId, await advicesOf(taskId)] as const)));
  const epochs = new Map((await db.select({ id: tasks.id, epoch: tasks.directionEpoch }).from(tasks).where(inArray(tasks.id, taskIds))).map((task) => [task.id, task.epoch]));
  const rounds = new Map(await Promise.all(taskIds.map(async (taskId) =>
    [taskId, (await taskLineageRounds(taskId)).map((item) => ({ ...item, ...keyParts(item.key) }))] as const)));
  const runIds = [...new Set(rows.flatMap((row) => row.trigger === "dispute" && row.runId ? [row.runId] : []))];
  const ruled = new Map((runIds.length ? await db.select({
    runId: freeReviewRounds.runId, round: freeReviewRounds.round, resolution: freeReviewRounds.disputeResolution,
  }).from(freeReviewRounds).where(inArray(freeReviewRounds.runId, runIds)) : []).map((item) => [recurrenceKey(item.runId, item.round), item.resolution]));
  return rows.map((row): ReviewAdvice => ({
    id: row.id,
    taskId: row.taskId,
    trigger: row.trigger as ReviewAdviceTrigger,
    status: row.status as ReviewAdviceStatus,
    runId: row.runId,
    round: row.round,
    sessionId: row.sessionId,
    lineages: row.lineages,
    previousId: row.previousId,
    userNote: row.userNote,
    advisor: row.agentType
      ? { agentType: row.agentType as AgentType, executorId: row.executorId, model: row.model, reasoningEffort: row.reasoningEffort }
      : null,
    conclusion: row.conclusion as ReviewAdviceConclusion | null,
    submission: row.submission,
    question: row.question,
    decidedBy: row.decidedBy as ReviewAdvice["decidedBy"],
    decidedAt: row.decidedAt,
    chosen: row.chosen,
    userReply: row.userReply,
    quiet: row.quiet,
    resolution: row.trigger === "dispute" && row.runId && row.round !== null
      ? (ruled.get(recurrenceKey(row.runId, row.round)) ?? null) as FreeReviewDisputeResolution | null : null,
    stance: row.stance && row.stanceAt ? {
      kind: row.stance as ReviewAdviceStanceKind, summary: row.stanceSummary ?? "", reason: row.stanceReason, plan: row.stancePlan, at: row.stanceAt,
    } : null,
    overturned: row.overturnedAt ? { at: row.overturnedAt, note: row.overturnNote } : null,
    overturnable: adviceOverturnable(row, siblings.get(row.taskId) ?? []),
    retryable: adviceRetryable(row, siblings.get(row.taskId) ?? [], epochs.get(row.taskId) ?? null),
    aftermath: aftermathOf(row, rounds.get(row.taskId) ?? []),
    endedNote: row.endedNote,
    createdAt: row.createdAt,
    finishedAt: row.finishedAt,
  }));
}

/** 这一轮（驳回那种）还没有人去问的记录：执行者这一轮收尾之后才起。 */
export async function unlaunchedDispute(taskId: string): Promise<AdviceRow | null> {
  return (await db.select().from(reviewAdvices).where(and(
    eq(reviewAdvices.taskId, taskId), eq(reviewAdvices.trigger, "dispute"), eq(reviewAdvices.status, "running"), isNull(reviewAdvices.launchedAt),
  )).limit(1)).at(0) ?? null;
}
