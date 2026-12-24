import { asc, eq } from "drizzle-orm";
import { db } from "./db/index.js";
import { sessions, tasks } from "./db/schema.js";
import { execFileText as exec } from "./exec.js";
import type { WorkspaceRoot } from "./file-browser.js";
import { readRawChanges, type ChangedPath } from "./git-diff.js";
import { pathLens, type PathLens } from "./task-artifact-paths.js";
import { runWindows, type RunWindow } from "./task-artifact-windows.js";
import { existingTaskWorkspacePath, isolatedWorkspaceOwner } from "./task-workspace.js";
import { isDiagnosticSession } from "./turn-failure.js";

// 「这个目录里的东西，凭什么算这个任务的」：目录是不是它独占的、它在哪几段时间里跑过、那几段里
// 有哪些提交。怎么拿这些线索下结论在 `task-artifacts.ts`。

export type ArtifactTask = typeof tasks.$inferSelect;

export interface ArtifactScope {
  /** 目录独占：在这个目录里本身就是归属证据，不问时间。 */
  exclusive: boolean;
  /** 它在跑的那几段。独占时也算出来，但不拿来筛。 */
  windows: RunWindow[];
  /** 任务第一次开跑的时刻；null = 没跑过。 */
  firstRunAt: string | null;
  /** 归属链上的任务（自己 + 共用同一个目录、算得上同一摊活的那些）。 */
  owners: ArtifactTask[];
  /** 回合记录缺了哪些段——人话，面板直接显示。 */
  gaps: string[];
}

/**
 * 这个工作区是不是这个任务独占的：目录正好是归属任务那个约定的 worktree。
 *
 * 只核对路径，不看 `root.source`：共享主仓任务的会话 cwd 就是主仓，`source` 照样是 `session`。
 * 跟着**团队领队**目录干活的执行者不算独占——几个兄弟在同一个目录里，各自那一页得由时间去分；
 * 领队自己那一页是整组汇总，算独占。审查任务跟到被审任务是一对一，也算。
 */
export async function isExclusiveRoot(task: ArtifactTask, root: WorkspaceRoot, lens: PathLens = pathLens()): Promise<boolean> {
  const owner = await isolatedWorkspaceOwner(task);
  if (!owner || !root.repo) return false;
  const workspace = await existingTaskWorkspacePath(task, root.repo);
  if (!workspace || !(await lens.sameDir(workspace, root.path))) return false;
  if (owner === task.id) return true;
  const ownerRow = (await db.select({ mode: tasks.mode }).from(tasks).where(eq(tasks.id, owner))).at(0);
  return ownerRow?.mode !== "team";
}

/**
 * 运行时间算在这个工作区头上的那些任务：自己，审查任务加上被审的那个，领队加上全部执行者。
 *
 * 团队这条边只往下走：领队是常驻调度台，它的回合横跨整组的工作时间，反过来下发给每个执行者
 * 等于把兄弟做的东西全认进来。普通派生任务的 `parentId` 不算，它有自己的工作目录。
 */
export async function workspaceRunOwners(task: ArtifactTask): Promise<ArtifactTask[]> {
  const owners = [task];
  const seen = new Set([task.id]);
  for (let cursor = 0; cursor < owners.length; cursor += 1) {
    const current = owners[cursor]!;
    if (current.reviewOf && !seen.has(current.reviewOf)) {
      seen.add(current.reviewOf);
      const row = (await db.select().from(tasks).where(eq(tasks.id, current.reviewOf))).at(0);
      if (row && row.projectId === task.projectId) owners.push(row);
    }
    if (current.mode === "team") {
      const crew = await db.select().from(tasks).where(eq(tasks.parentId, current.id));
      for (const row of crew) {
        if (seen.has(row.id) || row.projectId !== task.projectId) continue;
        seen.add(row.id);
        owners.push(row);
      }
    }
  }
  return owners;
}

/**
 * 任务第一次真的开跑的时刻。启动前就失败时会留一条只为显示错误的诊断会话，它不算跑过——所以
 * 不能 `limit(1)`，第一条可能正是它。
 */
async function firstRunAt(taskId: string): Promise<string | null> {
  const rows = await db.select({
    startedAt: sessions.startedAt,
    endedAt: sessions.endedAt,
    turnStartedAt: sessions.turnStartedAt,
    cliSessionId: sessions.cliSessionId,
    commandLine: sessions.commandLine,
    activeMs: sessions.activeMs,
    exitStatus: sessions.exitStatus,
  }).from(sessions)
    .where(eq(sessions.taskId, taskId))
    .orderBy(asc(sessions.startedAt));
  return rows.find((row) => !isDiagnosticSession(row))?.startedAt ?? null;
}

export async function resolveArtifactScope(task: ArtifactTask, root: WorkspaceRoot, lens: PathLens): Promise<ArtifactScope> {
  const owners = await workspaceRunOwners(task);
  const [exclusive, runs, first] = await Promise.all([
    isExclusiveRoot(task, root, lens),
    runWindows(owners, root, lens),
    firstRunAt(task.id),
  ]);
  // 独占目录不按时间筛，「这一段算不准」跟它无关。
  return { exclusive, windows: runs.windows, firstRunAt: first, owners, gaps: exclusive ? [] : runs.gaps };
}

/** 一次 `git log` 最多回看这么多个提交；每段区间各算一次。 */
const MAX_WINDOW_COMMITS = 500;
/** 区间太多时只查最近这几段（每段一次 git log，不能无上限地 fork 进程）。 */
const MAX_WINDOW_QUERIES = 12;

/**
 * `--since` 是遍历边界，碰到更早的提交就剪枝，而提交日期沿历史不保证单调（rebase、改过系统时间）：
 * 祖先里真正落在区间内的那条会被静默剪掉。`--since-as-filter`（git 2.37+）只过滤输出。只问一次。
 */
let sinceAsFilter: Promise<boolean> | null = null;
const supportsSinceAsFilter = (root: string): Promise<boolean> => {
  sinceAsFilter ??= exec("git", ["-C", root, "log", "--since-as-filter=1970-01-01", "--max-count=0"])
    .then(() => true, () => false);
  return sinceAsFilter;
};

/** 一次落在运行区间里、动过某条路径的提交。 */
export interface CommitEvidence {
  hash: string;
  /** 提交时刻（毫秒）。 */
  at: number;
  /** 落在精确区间（而不是估出来的区间）里。 */
  exact: boolean;
  /** 这次提交新建了它。 */
  added: boolean;
  /** 这次提交落下的内容（见 git-diff.ts `ChangedPath.blob`）。 */
  blob: string | null;
}

/**
 * 没有任务分支可比时的「已提交」那一档：**落在运行区间里的提交**动过哪些路径。
 *
 * 每段区间各查一次，不查它们的外包络：几个月后再续聊，中间横着几百个无关提交，额度会先被它们吃掉。
 * 每条路径带上是哪几次提交动的，调用方要拿去跟磁盘上现在这份比内容（task-artifact-version.ts）。
 * 合并提交默认不列路径，「事后把别的分支合进来」带来的那一堆不会算到这里。
 */
export async function committedInWindows(
  root: string,
  windows: readonly RunWindow[],
): Promise<{ commits: Map<string, CommitEvidence[]>; incomplete: string[] }> {
  const commits = new Map<string, CommitEvidence[]>();
  const incomplete: string[] = [];
  const asFilter = await supportsSinceAsFilter(root);
  const picked = [...windows].sort((a, b) => b.start - a.start).slice(0, MAX_WINDOW_QUERIES);
  let full = false;
  for (const window of picked) {
    const found = await commitsBetween(root, [
      `${asFilter ? "--since-as-filter" : "--since"}=${new Date(window.start).toISOString()}`,
      // 开着的那一段（还在写）不设上界：Infinity 塞进 Date 只会抛。
      ...(Number.isFinite(window.end) ? [`--until=${new Date(window.end).toISOString()}`] : []),
    ]);
    for (const { hash, at, files } of found) {
      for (const { path, added, blob } of files) {
        const evidence = { hash, at, exact: !window.approx, added, blob };
        const list = commits.get(path);
        if (list) list.push(evidence);
        else commits.set(path, [evidence]);
      }
    }
    full ||= found.length >= MAX_WINDOW_COMMITS;
  }
  if (full) incomplete.push("它跑过的某一段里提交太多，已提交那一档只回看了最近的一批");
  if (!asFilter) incomplete.push("这台机器的 git 偏老，已提交那一档按提交日期截断遍历，历史日期乱序时可能漏掉几条");
  if (windows.length > picked.length) {
    incomplete.push(`它跑过的区间太多，已提交那一档只查了最近的几段（跳过 ${windows.length - picked.length} 段）`);
  }
  return { commits, incomplete };
}

async function commitsBetween(root: string, range: string[]) {
  const commits: { hash: string; at: number; files: ChangedPath[] }[] = [];
  // `log.showSignature` 打开时会在提交前面插一段验签文字，关掉。
  const args = [...range, `--max-count=${MAX_WINDOW_COMMITS}`, "--no-show-signature", "--format=%H %ct"];
  for (const record of await readRawChanges(root, "log", args)) {
    if (typeof record === "string") {
      const [hash, seconds] = record.split(" ");
      commits.push({ hash: hash!, at: Number(seconds) * 1000, files: [] });
    } else commits.at(-1)?.files.push(record);
  }
  return commits;
}
