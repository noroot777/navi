// 「做完了、还没验收，却和要合入的分支冲突了」那一格（Task.mergeConflict），服务端与两端界面共用。
//
// 判定在服务端后台算好（server/src/merge-conflict-watch.ts：只读预演，两边的提交变了才重算），界面只读这一格。
// 没有冲突、没算出来、任务不在「等验收」上：省略。冲突没了，这一格自己就没了。

/**
 * 把冲突交给任务自己去解之后，走到哪一步了：
 *   queued  排着，还没送进它的会话；
 *   working 送到了，它正在解（停在提问、检查点上也算 —— 那一刻看任务自己的状态）；
 *   ended   那一轮结束了，冲突还在；
 *   failed  没送到（`note` 是原因）。
 */
export interface ConflictHandoffView {
  at: string;
  state: "queued" | "working" | "ended" | "failed";
  note: string | null;
}

export interface TaskMergeConflict {
  targetBranch: string;
  conflictFiles: string[];
  /** 这一份冲突还没交给任务解过为 null。 */
  handoff: ConflictHandoffView | null;
}

/** 已经交给它、正在办：界面收起「让它解」，改说「正在解决」。 */
export function conflictInHand(conflict: TaskMergeConflict | null | undefined): boolean {
  return conflict?.handoff?.state === "queued" || conflict?.handoff?.state === "working";
}
