// 顾问记录跟着任务接力。结论、执行者的表态、用户的选择都是**状态**，会话历史里带不全：对端接着修时交接要附它，
// 又熔断时要按它认「这条谱系问过没有」。
//
// 执行器 profile 是源机本地的主键，不带（同 handoff-types.ts 顶上那条规矩）。正在问、或者问完了接下来那一笔（发修复、
// 记裁定、把选择题摆给用户）还没办时不导出（handoff.ts，几秒后重试），所以那一笔不会在搬运途中丢掉。清单里万一还有
// 正在问的，到这边收成「没问成」并写明原因。
import { and, asc, eq, inArray } from "drizzle-orm";
import { db } from "../db/index.js";
import { reviewAdvices, tasks } from "../db/schema.js";
import { questionWaitMatches } from "../task-wait-ownership.js";
import type { AdviceRow } from "./store.js";

export type HandoffAdvice = Omit<AdviceRow, "taskId" | "executorId" | "resumeEpoch" | "askedOccupancy" | "decisionMessageId"> & {
  /** 任务上现在挂着的那道提问就是它摆的。占位和消息 id 过去都会重新生成，带的是关系，落地时按新的那份接上。 */
  asksQuestion?: boolean;
};

export async function collectAdvices(taskId: string): Promise<HandoffAdvice[]> {
  const task = (await db.select().from(tasks).where(eq(tasks.id, taskId))).at(0);
  const standing = task?.question && questionWaitMatches(task) ? task.waitOwnership!.question!.occupancy : null;
  return (await db.select().from(reviewAdvices).where(eq(reviewAdvices.taskId, taskId)).orderBy(asc(reviewAdvices.createdAt)))
    .map(({ taskId: _task, executorId: _executor, resumeEpoch: _owed, askedOccupancy, decisionMessageId: _message, ...row }) =>
      ({ ...row, ...(standing && askedOccupancy === standing ? { asksQuestion: true } : {}) }));
}

const objectOr = <T>(value: T | null | undefined): T | null => (value && typeof value === "object" ? value : null);

/** 这几条待发送消息里，哪一条是在定哪一次顾问的题（按消息 id）。 */
export async function decisionsBy(messageIds: string[]): Promise<Map<string, string>> {
  const rows = messageIds.length ? await db.select({ id: reviewAdvices.id, message: reviewAdvices.decisionMessageId }).from(reviewAdvices)
    .where(and(inArray(reviewAdvices.decisionMessageId, messageIds), eq(reviewAdvices.status, "decided"))) : [];
  return new Map(rows.map((row) => [row.message!, row.id]));
}

/** 消息落地换了新 id：定过题的那几条，把新 id 接回顾问记录上。 */
export function relinkDecisions(advices: (typeof reviewAdvices.$inferInsert)[], payload: readonly { decidesAdvice?: string | null }[], rows: readonly { id: string }[]): void {
  payload.forEach((message, index) => {
    const advice = message.decidesAdvice ? advices.find((row) => row.id === message.decidesAdvice && row.status === "decided") : undefined;
    if (advice) advice.decisionMessageId = rows[index]!.id;
  });
}

export function adviceImportRows(taskId: string, payload: readonly HandoffAdvice[] | null | undefined, at: string, occupancy: string | null): (typeof reviewAdvices.$inferInsert)[] {
  if (!Array.isArray(payload)) return [];
  return (payload as readonly HandoffAdvice[]).filter((row) => row && typeof row.id === "string" && typeof row.trigger === "string").map(({ asksQuestion, ...row }) => ({
    ...row, askedOccupancy: asksQuestion ? occupancy : null, decisionMessageId: null, taskId, executorId: null, resumeEpoch: null, epoch: Number(row.epoch) || 0, quiet: row.quiet === true,
    lineages: Array.isArray(row.lineages) ? row.lineages : [],
    submission: objectOr(row.submission), question: objectOr(row.question),
    ...(row.status === "running" ? { status: "failed", endedNote: "任务接力到了这台机器，那一次询问留在原机上没有问完", finishedAt: at } : {}),
  }));
}
