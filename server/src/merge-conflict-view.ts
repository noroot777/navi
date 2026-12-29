// 任务快照上的 `mergeConflict`：和要合入的分支冲突了没有、交给它解了没有。只读表，不跑 git —— 列表一次几百条都走
// 这里；结论由 merge-conflict-watch.ts 在后台算好，交接走到哪一步在 conflict-ledger.ts。
import { and, eq, inArray } from "drizzle-orm";
import { isAcceptedStage, type TaskStage } from "@navi/shared";
import type { ConflictHandoffView, TaskMergeConflict } from "@navi/shared/merge-conflict";
import { asideTurns } from "./aside-turns.js";
import { db } from "./db/index.js";
import { taskMergeChecks, type tasks } from "./db/schema.js";
import { isActivePhase, latestConflictHandoffs, type ConflictHandoffRow } from "./conflict-ledger.js";
import { awaitsMerge } from "./merge-conflict-check.js";

type TaskRow = typeof tasks.$inferSelect;
type MergeCheck = typeof taskMergeChecks.$inferSelect;

export async function mergeConflictViews(rows: TaskRow[]): Promise<Map<string, TaskMergeConflict>> {
  const out = new Map<string, TaskMergeConflict>();
  const open = rows.filter((row) => row.useWorktree && !row.archived && !isAcceptedStage(row.stage as TaskStage | null));
  if (!open.length) return out;
  const ids = open.map((row) => row.id);
  const [handoffs, conflicts] = await Promise.all([
    latestConflictHandoffs(ids),
    db.select().from(taskMergeChecks).where(and(inArray(taskMergeChecks.taskId, ids), eq(taskMergeChecks.state, "conflict")))
      .then((found) => new Map(found.map((row) => [row.taskId, row] as const))),
  ]);
  for (const row of open) {
    const view = mergeConflictView(row, handoffs.get(row.id), conflicts.get(row.id));
    if (view) out.set(row.id, view);
  }
  // 审查、讨论、顾问还没说完：接下来多半还要改，现在催用户解冲突没有意义，点了也不接。说完还冲突着就自己回来。
  // 已经交给它在解的照旧说。
  const idle = [...out].filter(([, view]) => !view.handoff || view.handoff.state === "ended" || view.handoff.state === "failed").map(([taskId]) => taskId);
  for (const taskId of (await asideTurns(idle)).keys()) out.delete(taskId);
  return out;
}

/** 一条任务的那一格：`last` = 它最近那次交接，`check` = 预演的结论。 */
export function mergeConflictView(task: TaskRow, last: ConflictHandoffRow | undefined, check: MergeCheck | null | undefined): TaskMergeConflict | null {
  const [party] = last?.others ?? [];
  if (last && isActivePhase(last.phase)) {
    // 在替下游解前置冲突的那段不挂这一格：它自己的会话里写着，下游那边也看得到。
    if (last.kind !== "target" || !party) return null;
    return { targetBranch: party.name, conflictFiles: last.files,
      handoff: { at: last.createdAt, state: last.phase === "delivered" ? "working" : "queued", note: null } };
  }
  // 不在等合并了（重新跑起来、流程改成只打标签…）：上次算的那一行还在库里，但不再是它的事。
  if (check?.state !== "conflict" || !awaitsMerge(task)) return null;
  // 上一次交接只在说的还是同一份冲突（两边的提交都没动）时才提。
  const same = last?.kind === "target" && last.sourceCommit === check.sourceCommit && party?.commit === check.targetCommit;
  const state: ConflictHandoffView["state"] | null = same && (last.phase === "ended" || last.phase === "failed") ? last.phase : null;
  return { targetBranch: check.targetBranch, conflictFiles: check.files,
    handoff: state ? { at: last!.createdAt, state, note: last!.note } : null };
}
