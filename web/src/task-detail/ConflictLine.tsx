// 会话最后那一行：做完了、还没验收，和目标分支有冲突。没有冲突就没有这一行，解掉了它自己消失。
// 点那句话看冲突文件；「让它解」把冲突交给这条任务，之后这一行改说正在解决（刷新之后照旧）。
import { useId, useState, type ReactNode } from "react";
import type { TaskMergeConflict } from "@navi/shared/merge-conflict";
import { CheckAction, FileList } from "../acceptance/CheckRow.tsx";
import { conflictLastTry, conflictProgress } from "../lib/conflictCopy.ts";
import "./conflict-line.css";

/** 两处「让它解」各自的动作：这条任务自己的、它在等的那几条前置的。 */
export type ConflictActions = { resolve: () => Promise<void>; retry: () => Promise<void> };

/** 点一下铺开冲突文件的那句话。 */
export function ConflictFiles({ files, children }: { files: readonly string[]; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  if (!files.length) return <span className="conflict-line-say">{children}</span>;
  return (
    <>
      <button type="button" className="conflict-line-say" aria-expanded={open} aria-controls={listId}
        onClick={() => setOpen((value) => !value)}>{children}</button>
      {open && <div className="conflict-line-files" id={listId}><FileList files={files} /></div>}
    </>
  );
}

/** 按下去到服务端答复之前转圈；结局由任务快照带回来。 */
export function ConflictAction({ onAct, children }: { onAct: () => Promise<void>; children: ReactNode }) {
  const [busy, setBusy] = useState(false);
  return <CheckAction busy={busy} onClick={() => { setBusy(true); void onAct().finally(() => setBusy(false)); }}>{children}</CheckAction>;
}

export function ConflictLine({ conflict, onResolve }: { conflict: TaskMergeConflict; onResolve?: () => Promise<void> }) {
  const progress = conflictProgress(conflict);
  if (progress) return <div className="live-strip conflict-line" role="status"><ConflictFiles files={conflict.conflictFiles}>{progress}</ConflictFiles></div>;
  const last = conflictLastTry(conflict);
  return (
    <div className="live-strip conflict-line" role="status">
      <ConflictFiles files={conflict.conflictFiles}><span className="is-attn">和 {conflict.targetBranch} 有冲突</span></ConflictFiles>
      {last && <span>{last}</span>}
      {onResolve && <ConflictAction onAct={onResolve}>让它解</ConflictAction>}
    </div>
  );
}
