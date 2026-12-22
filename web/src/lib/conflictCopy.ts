// 「和目标分支有冲突」那一格（Task.mergeConflict）在三处怎么说：侧栏行尾、会话最后那一行、验收台前提列。
// 说的是同一件事，所以字只在这里写一遍。
import type { TaskMergeConflict } from "@navi/shared/merge-conflict";

export const RESOLVING_TEXT = "正在解决冲突";

/** 已经交给它、正在办时的那一句；还没交、没交成为 null。 */
export function conflictProgress(conflict: TaskMergeConflict): string | null {
  if (conflict.handoff?.state === "queued") return "已交给它，等它接手";
  return conflict.handoff?.state === "working" ? RESOLVING_TEXT : null;
}

/** 上一次交给它的结果：没送到、或那一轮没解掉。没交过为 null。 */
export function conflictLastTry(conflict: TaskMergeConflict): string | null {
  const { state, note } = conflict.handoff ?? {};
  if (state === "failed") return note ? `没送到：${note}` : "没送到";
  if (state === "ended") return note ? `上一轮没解掉：${note}` : "上一轮没解掉";
  return null;
}
