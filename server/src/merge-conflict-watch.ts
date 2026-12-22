// 做完了、还没验收的任务，此刻还合不合得进它的目标分支 —— 后台算好、存进 task_merge_checks，列表和验收台只读表
// （merge-conflict-view.ts）。只读预演（merge-conflict-check.ts）：不碰检出、索引和分支，**不叫醒任何任务**，
// 要不要让任务去解由用户点（merge-conflict-handoff.ts）。
//
// 两个提交就是缓存键：任务分支头和目标分支头都没动就不再算。每隔一会儿每个项目读一次全部分支头（一条
// `for-each-ref`），命令行里提交、合并的下一次就看得见；任务完成、改了目标分支这些 Navi 自己知道的事，听事件
// 总线，不等那一扫。没算出来的隔一阵再试，不当冲突。
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { isAcceptedStage, type TaskStage } from "@navi/shared";
import { acceptPlan, isFinalHumanGate } from "@navi/shared/workflow-policy";
import { taskBranchNames } from "@navi/shared/task-branch";
import { readOnlyGit } from "./accept-gate-preview.js";
import { bus } from "./bus.js";
import { db } from "./db/index.js";
import { projects, taskMergeChecks, tasks } from "./db/schema.js";
import { mergeOutcome, taskRepo } from "./merge-conflict-check.js";
import { plannedMergeTarget } from "./task-branch-plan.js";
import { isRepublishingView, republishTaskView } from "./task-republish.js";
import { taskWorkflowDef } from "./workflows.js";
import { now } from "./util.js";

type TaskRow = typeof tasks.$inferSelect;
export type MergeCheck = typeof taskMergeChecks.$inferSelect;

const UNKNOWN_RETRY_MS = 5 * 60_000;

/** 这一按会真的合并的、等着验收的任务。中途关口、只打标签、在项目目录里干活的都不在内。 */
export function awaitsMerge(task: TaskRow): boolean {
  if (task.status !== "done" || task.archived || !task.useWorktree || task.reviewOf) return false;
  if (isAcceptedStage(task.stage as TaskStage | null)) return false;
  const def = taskWorkflowDef(task.workflow);
  if (!isFinalHumanGate(def, task.workflowAt)) return false;
  const { merge } = acceptPlan(def, "human", task.workflowAt);
  return !!merge && merge !== "tag";
}

/** 仓库此刻全部本地分支的头：一次读完，后面判每条任务都不用再起 git。读不出来抛错，由调用方跳过这一趟。 */
async function branchHeads(repo: string): Promise<Map<string, string>> {
  const { stdout } = await readOnlyGit(repo, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads"]);
  return new Map(stdout.split("\n").filter(Boolean).map((line) => {
    const space = line.indexOf(" ");
    return [line.slice(space + 1).replace(/^refs\/heads\//, ""), line.slice(0, space)] as const;
  }));
}

const visible = (check: MergeCheck | null | undefined): string =>
  check?.state === "conflict" ? JSON.stringify([check.targetBranch, check.files]) : "";

/** 判一条：提交没变就沿用上次的；看得见的那一格变了才重发快照。返回此刻的结论，判不了（没有分支）为 null。 */
async function check(task: TaskRow, repo: string, heads: Map<string, string>, previous: MergeCheck | null,
  targetOf: (task: TaskRow) => Promise<string | null>, force = false): Promise<MergeCheck | null> {
  const source = taskBranchNames(task.id).map((name) => heads.get(name)).find(Boolean) ?? null;
  const targetBranch = source ? await targetOf(task) : null;
  const targetCommit = targetBranch ? heads.get(targetBranch) ?? null : null;
  let next: MergeCheck | null = null;
  if (source && targetBranch && targetCommit) {
    const same = previous && previous.sourceCommit === source && previous.targetCommit === targetCommit && previous.targetBranch === targetBranch;
    if (same && (previous.state !== "unknown" || (!force && Date.now() - Date.parse(previous.checkedAt) < UNKNOWN_RETRY_MS))) return previous;
    const outcome = await mergeOutcome(repo, targetCommit, source);
    if (outcome.state === "unknown" && !same) console.warn(`[navi] 没算出 task=${task.id} 能不能合进 ${targetBranch}：${outcome.error}`);
    next = { taskId: task.id, sourceCommit: source, targetBranch, targetCommit, state: outcome.state,
      files: outcome.state === "conflict" ? outcome.files : [], checkedAt: now() };
  }
  if (next) {
    const { taskId: _id, ...set } = next;
    await db.insert(taskMergeChecks).values(next).onConflictDoUpdate({ target: taskMergeChecks.taskId, set });
  } else if (previous) await db.delete(taskMergeChecks).where(eq(taskMergeChecks.taskId, task.id));
  if (visible(next) !== visible(previous)) {
    await republishTaskView([task.id]);
    bus.publish({ type: "task.acceptGate", taskId: task.id }); // 开着的验收台连同门禁基准一起重读
  }
  return next;
}

/** 目标分支怎么定跟验收同一份（plannedMergeTarget）；同名的一趟里只问一次 git。 */
function targetResolver(repo: string, heads: Map<string, string>): (task: TaskRow) => Promise<string | null> {
  const memo = new Map<string, Promise<string | null>>();
  return (task) => {
    const named = !task.baseTaskId || task.mergeTargetBranch ? task.acceptedTargetBranch || task.mergeTargetBranch || task.worktreeBase : null;
    if (named && heads.has(named)) return Promise.resolve(named);
    const key = `${task.baseTaskId && !task.mergeTargetBranch ? "none" : ""}|${named ?? ""}`;
    const found = memo.get(key) ?? plannedMergeTarget(task, repo).catch(() => null);
    memo.set(key, found);
    return found;
  };
}

const previousChecks = async (ids: string[]) => new Map((ids.length
  ? await db.select().from(taskMergeChecks).where(inArray(taskMergeChecks.taskId, ids)) : []).map((row) => [row.taskId, row] as const));

/** 扫一遍（一个项目，或全部）。新完成的排前面：目标分支一动，眼前那几条先算出来。 */
async function scan(projectId?: string): Promise<void> {
  const rows = (await db.select({ task: tasks, repoPath: projects.repoPath }).from(tasks).innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(and(eq(tasks.status, "done"), eq(tasks.archived, false), eq(tasks.useWorktree, true), isNull(tasks.reviewOf),
      ...(projectId ? [eq(tasks.projectId, projectId)] : []))).orderBy(desc(tasks.updatedAt)))
    .filter(({ task }) => awaitsMerge(task));
  const checks = await previousChecks(rows.map(({ task }) => task.id));
  for (const repo of new Set(rows.map((row) => row.repoPath))) {
    const heads = await branchHeads(repo).catch(() => null);
    if (!heads) continue; // 仓库此刻读不出来（目录没挂上、不是 git）：上次算的留着
    const targetOf = targetResolver(repo, heads);
    for (const { task } of rows.filter((row) => row.repoPath === repo)) {
      await check(task, repo, heads, checks.get(task.id) ?? null, targetOf)
        .catch((error) => console.error(`[navi] 冲突预演失败 task=${task.id}:`, error));
    }
  }
}

/** 立刻重判这一条（用户点「让它解」之前、解完一轮之后）。不在等验收、或分支没了返回 null。 */
export async function refreshMergeCheck(taskId: string): Promise<MergeCheck | null> {
  const found = await taskRepo(taskId);
  if (!found || !awaitsMerge(found.task)) return null;
  const heads = await branchHeads(found.repo);
  const previous = (await previousChecks([taskId])).get(taskId) ?? null;
  return check(found.task, found.repo, heads, previous, targetResolver(found.repo, heads), true);
}

// 一趟一趟排着来：两趟一起算同一条只会白跑两遍 git。同一个项目排着的那一趟还没开始，就不再排第二趟。
let tail: Promise<void> = Promise.resolve();
const waiting = new Set<string>();
export function scanMergeConflicts(projectId?: string): Promise<void> {
  const key = projectId ?? "";
  if (waiting.has(key)) return tail;
  waiting.add(key);
  tail = tail.then(() => { waiting.delete(key); return scan(projectId); })
    .catch((error) => console.error("[navi] 冲突预演扫描失败（下一次再扫）:", error));
  return tail;
}

const nudges = new Map<string, NodeJS.Timeout>();
function nudge(projectId: string): void {
  if (nudges.has(projectId)) return;
  nudges.set(projectId, setTimeout(() => { nudges.delete(projectId); void scanMergeConflicts(projectId); }, 500).unref());
}

let started = false;
/** 开机调一次（预览实例不调：它的数据是抄来的，项目仓库不归它看）。 */
export function startMergeConflictWatch(intervalMs = 15_000): void {
  if (started) return;
  started = true;
  bus.subscribe((event) => {
    if (event.type === "task.updated" && event.task.status === "done" && event.task.useWorktree && !isRepublishingView(event.task.id)) {
      nudge(event.task.projectId);
    } else if (event.type === "task.status" && event.status === "done") {
      void db.select({ projectId: tasks.projectId }).from(tasks).where(eq(tasks.id, event.taskId))
        .then(([row]) => { if (row) nudge(row.projectId); }, () => undefined);
    }
  });
  void scanMergeConflicts();
  setInterval(() => void scanMergeConflicts(), intervalMs).unref();
}
