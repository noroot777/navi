import { activeConflictHandoff, openConflictHandoff, targetPartyId } from "./conflict-ledger.js";
import { deliverConflictHandoff } from "./conflict-delivery.js";
import { targetConflictPrompt, type RemoteConflictTip } from "./conflict-prompt.js";
import { taskBranchHead, taskRepo } from "./merge-conflict-check.js";
import { commitAt } from "./task-branch-plan.js";
import { appendTaskTimeline, receiptLine } from "./task-timeline.js";

export type { RemoteConflictTip } from "./conflict-prompt.js";

// 验收撞冲突,是整条流程里唯一一处「后端做不下去、但 agent 做得了」的岔口:merge 只
// 会 abort 并如实报告(绝不强合),而没人去解冲突,任务就永远停在 awaiting_acceptance。
// 这里把来源任务叫醒,让它在**自己的分支**上把目标分支合进来解掉,解完用户再点验收
// 就退化成 fast-forward,仍然走原来那条确定性后端路径。还没点验收、用户看到冲突标记自己
// 点「让它解」的(merge-conflict-handoff.ts)走的是同一份交接。
export type ConflictHandoff = { notified: boolean; message: string };

// 交接分两步:验收锁**内**只登记(handOffConflict),真正的唤醒等锁释放之后才发
// (flushConflictHandoff)。锁内直接叫是叫不动的 —— continueTask 一进门就查
// isAcceptingTask,看见验收在进行中就静默退避返回 false,而这里当时是 `void` 掉的
// fire-and-forget,退避连个响都没有:时间线上写着「已叫醒该任务去解冲突」,任务却
// 一动没动(2026-08-14 现场:用户对着这句话干等了一早上)。
// 登记落在库里(conflict-ledger.ts):登记之后、发出之前重启了,开机补发(conflict-recovery.ts)。
export async function handOffConflict(
  task: { id: string; title: string },
  merge: { reason?: string; sourceBranch?: string; targetBranch?: string | null; conflictFiles?: string[]; preview?: boolean;
    asked?: boolean; remoteTip?: RemoteConflictTip },
): Promise<ConflictHandoff | null> {
  // 只接管真冲突。脏工作区、分支缺失这类是环境/用户侧问题,叫醒 agent 也解决不了。
  if (merge.reason !== "merge_conflict") return null;
  const files = merge.conflictFiles ?? [];
  const sourceBranch = merge.sourceBranch ?? "";
  const targetBranch = merge.targetBranch ?? "";
  if (!files.length || !sourceBranch || !targetBranch) return null;

  const remote = merge.remoteTip;
  const repo = (await taskRepo(task.id))?.repo ?? null;
  const opened = await openConflictHandoff({
    taskId: task.id, kind: "target", files,
    sourceCommit: repo ? await taskBranchHead(repo, task.id) : null,
    others: [{ kind: "target", id: targetPartyId(targetBranch), name: remote?.label ?? targetBranch, branch: targetBranch,
      commit: remote?.commit ?? (repo ? await commitAt(repo, targetBranch) : null) ?? "" }],
    prompt: targetConflictPrompt({ sourceBranch, targetBranch, conflictFiles: files, preview: merge.preview, asked: merge.asked, remote }),
  });
  if (!opened) {
    const working = (await activeConflictHandoff(task.id))?.kind === "prerequisite" ? "它正在解和另一条前置的冲突" : "它已经在解冲突了";
    return { notified: true, message: `${working}，完成后${merge.asked ? "" : "重新"}点验收即可。` };
  }
  const message = `已叫醒该任务去解冲突：它会在 ${sourceBranch} 上合并 ${remote ? `${remote.label} 的最新提交 ${remote.commit.slice(0, 12)}` : targetBranch} 并解决 ${files.length} 个冲突文件，完成后${merge.asked ? "" : "重新"}点验收即可（届时是 fast-forward）。`;
  await appendTaskTimeline(task.id, receiptLine(`冲突交接：${message}`));
  return { notified: true, message };
}

/**
 * 验收锁释放之后调用:把登记好的交接真正发出去。**必须在 endAccepting 之后**,否则
 * continueTask 会因为验收互斥静默退避(见上面)。
 *
 * 同步返回:唤醒本身是异步的,验收请求不能挂在整轮上等。
 */
export function flushConflictHandoff(taskId: string): void {
  void activeConflictHandoff(taskId).then((row) => { if (row?.phase === "queued") deliverConflictHandoff(row); })
    .catch((error) => console.error(`[navi] 冲突交接没能发出 task=${taskId}（每分钟再试）:`, error));
}
