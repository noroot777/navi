// 「这两版合得到一起吗」—— 只读预演，不碰任何检出、索引和分支。三种答案分开说：合得来 / 有冲突（哪些文件）/
// 没算出来。**没算出来不是冲突**：git 出错、或者仓库给这些文件配了自己的合并驱动（预演不执行它，真合并时多半
// 就合掉了），都不许报成冲突。
//
// 预演本体是验收前置命令的「合并预览」那一套（accept-gate-preview.ts），这里只加上驱动那一条。
import { eq } from "drizzle-orm";
import { isAcceptedStage, type TaskStage } from "@navi/shared";
import { acceptPlan, isFinalHumanGate } from "@navi/shared/workflow-policy";
import { db } from "./db/index.js";
import { projects, tasks } from "./db/schema.js";
import { mergeDrivers, previewMerge } from "./accept-gate-preview.js";
import { expandHome, resolveWorktreeBranchName } from "./git.js";
import { commitAt } from "./task-branch-plan.js";
import { taskWorkflowDef } from "./workflows.js";

export type MergeOutcome = { state: "clean" } | { state: "conflict"; files: string[] } | { state: "unknown"; error: string };

export async function mergeOutcome(repoPath: string, target: string, source: string): Promise<MergeOutcome> {
  const repo = expandHome(repoPath);
  try {
    const merged = await previewMerge(repo, target, source);
    if ("tree" in merged) return { state: "clean" };
    if ("error" in merged) return { state: "unknown", error: merged.error };
    const drivers = await mergeDrivers(repo, target, source);
    if (drivers.length) return { state: "unknown", error: `这些文件要用仓库自配的合并驱动（${drivers.join("、")}）` };
    return { state: "conflict", files: merged.conflicts };
  } catch (error) {
    return { state: "unknown", error: error instanceof Error ? error.message : String(error) };
  }
}

export type TaskRepo = { task: typeof tasks.$inferSelect; repo: string };

export async function taskRepo(taskId: string): Promise<TaskRepo | null> {
  const task = (await db.select().from(tasks).where(eq(tasks.id, taskId))).at(0);
  const project = task && (await db.select({ repoPath: projects.repoPath }).from(projects).where(eq(projects.id, task.projectId))).at(0);
  return task && project ? { task, repo: expandHome(project.repoPath) } : null;
}

/** 它的任务分支此刻停在哪个提交；分支没了是 null。 */
export async function taskBranchHead(repo: string, taskId: string): Promise<string | null> {
  return commitAt(repo, await resolveWorktreeBranchName(repo, taskId));
}

/**
 * 这一按会真的合并的、等着验收的任务。中途关口、只打标签、在项目目录里干活的都不在内。标不标、算不算、
 * 接不接「让它解」都问这一份。
 */
export function awaitsMerge(task: TaskRepo["task"]): boolean {
  if (task.status !== "done" || task.archived || !task.useWorktree || task.reviewOf) return false;
  if (isAcceptedStage(task.stage as TaskStage | null)) return false;
  const def = taskWorkflowDef(task.workflow);
  if (!isFinalHumanGate(def, task.workflowAt)) return false;
  const { merge } = acceptPlan(def, "human", task.workflowAt);
  return !!merge && merge !== "tag";
}
