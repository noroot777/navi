import type { TaskListItem } from "@navi/shared";
import type { TaskMergeConflict } from "@navi/shared/merge-conflict";
import { useState } from "react";
import { api } from "../lib/api.ts";
import { conflictLastTry, conflictProgress } from "../lib/conflictCopy.ts";
import { CheckAction, CheckRow, FileList } from "./CheckRow.tsx";

/**
 * 前提列里「和目标分支有冲突」那一行，验收台上说冲突只有这一处：后台标出来的、合并预览挡下的、点了验收撞上的，
 * 都是任务自己那一格（Task.mergeConflict）。交给它之后这一行跟着那一格走，刷新也在；冲突没了，这一行就没了。
 */
export function ConflictCheck({ task, conflict, disabled, notify }: {
  task: TaskListItem;
  conflict: TaskMergeConflict;
  disabled: boolean;
  notify: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const files = conflict.conflictFiles.length ? <FileList files={conflict.conflictFiles} /> : undefined;
  const progress = conflictProgress(conflict);
  if (progress) return <CheckRow check="conflict" tone="live" text={progress} state={<code>{conflict.targetBranch}</code>} detail={files} />;
  const resolve = async () => {
    setBusy(true);
    try {
      await api.resolveMergeConflict(task.id);
    } catch (reason) {
      notify(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };
  return (
    <CheckRow check="conflict" tone="block" text={<>和 <code>{conflict.targetBranch}</code> 有冲突</>}
      state={conflictLastTry(conflict) ?? (conflict.conflictFiles.length ? `${conflict.conflictFiles.length} 个文件` : null)}
      detail={files}
      tools={<CheckAction disabled={disabled} busy={busy} onClick={() => void resolve()}>让它解</CheckAction>} />
  );
}
