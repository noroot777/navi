// 顾问记录跟着任务接力。结论、执行者的表态、用户的选择都是**状态**，会话历史里带不全：对端接着修时交接要附它，
// 又熔断时要按它认「这条谱系问过没有」。
//
// 执行器 profile 是源机本地的主键，不带（同 handoff-types.ts 顶上那条规矩）。正在问的那一次过不去 —— 顾问的回合
// 留在源机上 —— 到对端收成「没问成」并写明原因；还没办的那一笔（发修复、记裁定）同样不带，由用户在对端接着点。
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
