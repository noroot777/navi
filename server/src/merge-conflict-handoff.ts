// 用户在冲突标记旁点「解决」：把和目标分支的冲突交给任务自己解。走的是验收撞冲突那**同一份交接**
// （accept-conflict.ts），只是不用先点一次验收。只有这一按会叫醒它，后台算出冲突只做标记。
import type { Hono } from "hono";
import { isAcceptedStage, type TaskStage } from "@navi/shared";
import { flushConflictHandoff, handOffConflict } from "./accept-conflict.js";
import { ASIDE_REFUSAL, asideTurns } from "./aside-turns.js";
import { beginAccepting, endAccepting } from "./acceptance-lock.js";
import { activeConflictHandoff } from "./conflict-ledger.js";
import { conflictHandoffChanged, settleConflictHandoff } from "./conflict-settle.js";
import { releaseFreeWorkflowAction, tryAcquireFreeWorkflowAction } from "./free-workflow-lock.js";
import { resolveWorktreeBranchName } from "./git.js";
import { awaitsMerge, taskRepo } from "./merge-conflict-check.js";
import { refreshMergeCheck } from "./merge-conflict-watch.js";
import { IS_PREVIEW_INSTANCE, previewRefusal } from "./preview-instance.js";

export type HandoffResult = { ok: true; message: string } | { ok: false; error: string };

// 连点两下、两个页面各点一下：同一次交接，答复也是同一份。
const inFlight = new Map<string, Promise<HandoffResult>>();
export function handOffTargetConflict(taskId: string): Promise<HandoffResult> {
  const running = inFlight.get(taskId);
  if (running) return running;
  const next = handOff(taskId).finally(() => { inFlight.delete(taskId); });
  inFlight.set(taskId, next);
  return next;
}

async function handOff(taskId: string): Promise<HandoffResult> {
  const refuse = (error: string): HandoffResult => ({ ok: false, error });
  if (IS_PREVIEW_INSTANCE) return refuse(previewRefusal("让任务解冲突"));
  await settleConflictHandoff(taskId);
  const found = await taskRepo(taskId);
  if (!found) return refuse("任务不存在");
  const { task, repo } = found;
  if (task.archived) return refuse("任务已归档，不能再交给它");
  if (isAcceptedStage(task.stage as TaskStage | null)) return refuse("这个任务已经验收过了");
  if (await activeConflictHandoff(taskId)) return { ok: true, message: "已经交给它了" };
  if (!awaitsMerge(task)) return refuse("这个任务不在等验收，或者没有独立的工作区可以解冲突");
  if (task.question) return refuse("它有一个提问在等你答复，先答复再让它解冲突");
  // 跟验收同一把互斥：登记与发出之间不许插进一次验收（那一按会自己再登记一份）。
  if (!beginAccepting(taskId)) return refuse("这个任务正在验收，等它结束再交");
  let handed: { message: string } | null = null;
  let locked = false;
  try {
    // 从查旁路到登记都拿着起旁路的那把锁：中间插不进一次派审、讨论或请顾问（aside-turns.ts 文件头）。
    locked = tryAcquireFreeWorkflowAction(taskId);
    if (!locked) return refuse("这个任务上正有别的操作在进行，等它结束再让它解冲突");
    const aside = (await asideTurns([taskId])).get(taskId);
    if (aside) return refuse(ASIDE_REFUSAL[aside]);
    const check = await refreshMergeCheck(taskId).catch(() => null);
    if (!check || check.state === "unknown") return refuse("没能算出它和目标分支冲不冲突，稍后再试");
    if (check.state === "clean") return refuse(`和 ${check.targetBranch} 已经没有冲突了`);
    handed = await handOffConflict(task, { reason: "merge_conflict", sourceBranch: await resolveWorktreeBranchName(repo, taskId),
      targetBranch: check.targetBranch, conflictFiles: check.files, asked: true });
  } finally {
    if (locked) releaseFreeWorkflowAction(taskId);
    endAccepting(taskId);
  }
  if (!handed) return refuse("这份冲突缺文件或分支信息，没能交给任务");
  const row = await activeConflictHandoff(taskId);
  if (row) await conflictHandoffChanged(row);
  // 必须在 endAccepting 之后：锁内叫醒会被验收互斥静默退避（见 accept-conflict.ts 顶部）。
  flushConflictHandoff(taskId);
  return { ok: true, message: handed.message };
}

export function mountMergeConflictRoutes(api: Hono): void {
  api.post("/tasks/:id/merge-conflict/handoff", async (c) => {
    const result = await handOffTargetConflict(c.req.param("id"));
    return result.ok ? c.json(result) : c.json({ error: result.error }, 409);
  });
}
