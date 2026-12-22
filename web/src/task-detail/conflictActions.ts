import { api } from "../lib/api.ts";
import type { ConflictActions } from "./ConflictLine.tsx";

/** 没办成的说出来；办成了不用说，那一行跟着任务快照换字。 */
export function conflictActionsOf(taskId: string, notify: (message: string) => void): ConflictActions {
  const run = async (act: () => Promise<unknown>) => {
    try { await act(); } catch (reason) { notify(reason instanceof Error ? reason.message : String(reason)); }
  };
  return { resolve: () => run(() => api.resolveMergeConflict(taskId)), retry: () => run(() => api.retryPrerequisiteConflict(taskId)) };
}
