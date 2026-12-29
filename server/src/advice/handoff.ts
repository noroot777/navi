// 顾问记录跟着任务接力。结论、执行者的表态、用户的选择都是**状态**，会话历史里带不全：对端接着修时交接要附它，
// 又熔断时要按它认「这条谱系问过没有」。
//
// 执行器 profile 是源机本地的主键，不带（同 handoff-types.ts 顶上那条规矩）。正在问、或者问完了接下来那一笔（发修复、
// 记裁定、把选择题摆给用户）还没办时不导出（handoff.ts，几秒后重试），所以那一笔不会在搬运途中丢掉。清单里万一还有
// 正在问的，到这边收成「没问成」并写明原因。
import { asc, eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { reviewAdvices } from "../db/schema.js";
import type { AdviceRow } from "./store.js";

export type HandoffAdvice = Omit<AdviceRow, "taskId" | "executorId" | "resumeEpoch">;

export async function collectAdvices(taskId: string): Promise<HandoffAdvice[]> {
  return (await db.select().from(reviewAdvices).where(eq(reviewAdvices.taskId, taskId)).orderBy(asc(reviewAdvices.createdAt)))
    .map(({ taskId: _task, executorId: _executor, resumeEpoch: _owed, ...row }) => row);
}

const objectOr = <T>(value: T | null | undefined): T | null => (value && typeof value === "object" ? value : null);

export function adviceImportRows(taskId: string, payload: readonly HandoffAdvice[] | null | undefined, at: string): (typeof reviewAdvices.$inferInsert)[] {
  if (!Array.isArray(payload)) return [];
  return (payload as readonly HandoffAdvice[]).filter((row) => row && typeof row.id === "string" && typeof row.trigger === "string").map((row) => ({
    ...row, taskId, executorId: null, resumeEpoch: null, epoch: Number(row.epoch) || 0,
    lineages: Array.isArray(row.lineages) ? row.lineages : [],
    submission: objectOr(row.submission), question: objectOr(row.question),
    ...(row.status === "running" ? { status: "failed", endedNote: "任务接力到了这台机器，那一次询问留在原机上没有问完", finishedAt: at } : {}),
  }));
}
