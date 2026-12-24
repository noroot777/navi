import { cappedGitStdout } from "./git-exec.js";
import { literalPathspec } from "./git-status.js";
import { expandHome, isGitRepo } from "./git.js";
import { execFileText as exec } from "./exec.js";
import { taskChangeScope, type ChangeScopeTask } from "./task-change-scope.js";
const DIFF_LIMIT_BYTES = 1024 * 1024;

export interface TaskDiffFile {
  path: string;
  additions: number | null;
  deletions: number | null;
  /** 改名/复制的来源路径。要按路径再单独 diff 这一个文件时，两头都得给 git。 */
  origPath: string | null;
}

export interface TaskDiffResult {
  available: boolean;
  sourceBranch: string;
  targetBranch: string | null;
  /** 对比基准。分支合过目标分支、而开工点带着别处代码时是一个合成的提交（task-change-scope.ts）。 */
  mergeBase: string | null;
  diff: string;
  files: TaskDiffFile[];
  truncated: boolean;
  limitBytes: number;
  reason?: string;
}

/** 单个文件在某个提交区间上的 diff。形状对齐工作区那份 `ScmFileDiff`，中间栏用同一个查看器渲染。 */
export interface TaskFileDiffResult {
  available: boolean;
  path: string;
  origPath: string | null;
  diff: string;
  truncated: boolean;
  limitBytes: number;
  binary: boolean;
  reason?: string;
}

/**
 * `--numstat -z` 的输出 → 文件清单。
 *
 * 必须走 `-z`：默认输出会把非 ASCII 路径按 C 风格转义成 `"\344\275\240.txt"`，中文文件名
 * 在清单上就是一串八进制——更要命的是那串东西**当不了 pathspec**，点它单独看 diff 会
 * 落空。`-z` 给的是原样字节。
 *
 * 代价是改名的记录形状不同：普通行是 `add\tdel\tpath\0`，改名/复制则把路径拆成两条独立
 * 记录 `add\tdel\t\0old\0new\0`（默认输出里那个 `{a => b}` 合成路径同样不能当 pathspec 用）。
 */
function parseNumstat(numstat: string): TaskDiffFile[] {
  const fields = numstat.split("\0");
  const files: TaskDiffFile[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const match = /^(\S+)\t(\S+)\t([\s\S]*)$/.exec(fields[index] ?? "");
    if (!match) continue;
    const [, additions, deletions, inlinePath] = match;
    let path = inlinePath;
    let origPath: string | null = null;
    if (!path) {
      origPath = fields[index + 1] ?? "";
      path = fields[index + 2] ?? "";
      index += 2;
    }
    if (!path) continue;
    files.push({
      path,
      origPath: origPath || null,
      additions: additions === "-" ? null : Number(additions),
      deletions: deletions === "-" ? null : Number(deletions),
    });
  }
  return files;
}

/** 单个文件在 `from..to` 上的 diff。改名时两头路径都要给，只给新路径会得到一份空 diff。 */
async function rangeFileDiff(
  repo: string,
  from: string,
  to: string,
  path: string,
  origPath: string | null,
  limitBytes: number,
): Promise<TaskFileDiffResult> {
  const result = await cappedGitStdout(repo, [
    "diff", "--no-ext-diff", "--no-color", "--unified=3", "-M", from, to, "--",
    ...(origPath ? [literalPathspec(origPath)] : []),
    literalPathspec(path),
  ], limitBytes);
  return {
    available: true,
    path,
    origPath,
    diff: result.text,
    truncated: result.truncated,
    limitBytes,
    binary: /^Binary files .* differ$/m.test(result.text),
  };
}

function fileDiffUnavailable(path: string, origPath: string | null, reason: string, limitBytes: number): TaskFileDiffResult {
  return { available: false, path, origPath, diff: "", truncated: false, limitBytes, binary: false, reason };
}

/** 动过的一个文件；`added` = 这段改动里新建出来的（改名、改内容都不算）。 */
export interface ChangedPath {
  path: string;
  added: boolean;
  /**
   * 改完那一版的内容编号，删掉的是全零。编号记在树里，内容对象本身丢了也读得到。
   * null = 编号记的不是文件内容（符号链接、子模块），没法拿磁盘上的文件去比。
   */
  blob: string | null;
}

/**
 * 问 `git diff` / `git log`「动过哪些路径、各自落成什么内容」。`--format` 打出来的那一段原样夹在中间
 * （字符串）。文件名里什么字节都可能有，所以只按 NUL 切，哪一段是路径由它前面那条记录说了算。
 *
 * 认「改了名又改了几行」要读内容，缺一个内容对象整条命令就失败；那时只认内容没变的改名，不用读。
 */
export async function readRawChanges(
  repo: string,
  command: "diff" | "log",
  args: readonly string[],
): Promise<(ChangedPath | string)[]> {
  const read = (renames: string) => exec(
    "git",
    ["--no-optional-locks", "-C", repo, command, "--raw", "--no-abbrev", renames, "-z", ...args],
    { maxBuffer: 64 * 1024 * 1024 }, // 一行约两百字节，几万个文件的提交也要装得下
  );
  const fields = (await read("-M").catch(() => read("-M100%"))).stdout.split("\0");
  const records: (ChangedPath | string)[] = [];
  for (let index = 0; index < fields.length;) {
    const field = fields[index++]!;
    // `git log` 会在每个提交的第一条前面多插一个换行。
    const [, mode, blob, status] = /^\n?:\d+ (\d+) [\da-f]+ ([\da-f]+) ([A-Z])\d*$/.exec(field) ?? [];
    if (!status) {
      if (field) records.push(field);
      continue;
    }
    if (status === "R" || status === "C") index += 1; // 改名占三段，取新名字
    const path = fields[index++];
    if (path) records.push({ path, added: status === "A", blob: mode === "120000" || mode === "160000" ? null : blob! });
  }
  return records;
}

export interface ChangedPaths {
  available: boolean;
  paths: string[];
  /** `paths` 里新建出来的那些。 */
  added: Set<string>;
  /** `paths` 各自落成的内容（见 `ChangedPath.blob`）：核「磁盘上这份是不是它那一版」就跟这里比。 */
  blobs: Map<string, string | null>;
  reason?: string;
}

async function changedPathsBetween(repo: string, base: string, head: string): Promise<ChangedPaths> {
  const changed = (await readRawChanges(repo, "diff", [base, head])).filter((record) => typeof record !== "string");
  return {
    available: true,
    paths: changed.map(({ path }) => path),
    added: new Set(changed.filter(({ added }) => added).map(({ path }) => path)),
    blobs: new Map(changed.map(({ path, blob }) => [path, blob])),
  };
}

const noChangedPaths = (reason: string): ChangedPaths => ({ available: false, paths: [], added: new Set(), blobs: new Map(), reason });

/**
 * 「这条任务自己动过哪些文件」，只要路径、不读内容——生成物面板每隔几秒问一次，用不着整份 diff。
 * 口径走 `taskChangeScope`，跟清单、单文件 diff 同源。已删除的也在里面，由调用方 stat 时滤掉。
 */
export async function taskBranchChangedPaths(repoPath: string, task: ChangeScopeTask): Promise<ChangedPaths> {
  const repo = expandHome(repoPath);
  const scope = await taskChangeScope(repo, task);
  if (!scope.ok) return noChangedPaths(scope.reason);
  return changedPathsBetween(repo, scope.base, scope.head).catch(() => noChangedPaths("task_diff_unreadable"));
}

/** 同一个问题，验收之后问：任务分支已经清理，读验收时冻结的那一段（合入前 → 合入后）。 */
export async function acceptedChangedPaths(
  repoPath: string,
  task: { stage?: string | null; acceptedBaseCommit?: string | null; acceptedMergeCommit?: string | null },
): Promise<ChangedPaths> {
  const { acceptedBaseCommit: base, acceptedMergeCommit: head } = task;
  if ((task.stage !== "merged" && task.stage !== "accepted") || !base || !head || base === head) {
    return noChangedPaths("no_accepted_snapshot");
  }
  return changedPathsBetween(expandHome(repoPath), base, head)
    .catch(() => noChangedPaths("accepted_snapshot_unreadable"));
}

/**
 * 「这条任务自己改了什么」的整份 diff。对比基准（`mergeBase`）与分支头由 `taskChangeScope` 定 ——
 * 整份 diff 和单文件 diff 必须问同一句话，否则清单上列出来的文件、点进去按另一段区间比，
 * 得到的会是另一份内容（甚至空的）。
 */
export async function taskBranchDiff(
  repoPath: string,
  task: ChangeScopeTask,
  limitBytes = DIFF_LIMIT_BYTES,
): Promise<TaskDiffResult> {
  const repo = expandHome(repoPath);
  const scope = await taskChangeScope(repo, task);
  const unavailable = (reason: string): TaskDiffResult => ({
    available: false,
    sourceBranch: scope.sourceBranch,
    targetBranch: scope.targetBranch,
    mergeBase: null,
    diff: "",
    files: [],
    truncated: false,
    limitBytes,
    reason,
  });
  if (!scope.ok) return unavailable(scope.reason);
  const { base, head, sourceBranch, targetBranch } = scope;
  try {
    const [{ stdout: numstat }, diff] = await Promise.all([
      exec("git", ["-C", repo, "diff", "--numstat", "-z", base, head], { maxBuffer: 16 * 1024 * 1024 }),
      cappedGitStdout(repo, ["diff", "--no-ext-diff", "--no-color", "--unified=3", base, head], limitBytes),
    ]);
    const files = parseNumstat(numstat);
    return {
      available: true,
      sourceBranch,
      targetBranch,
      mergeBase: base,
      diff: diff.text,
      files,
      truncated: diff.truncated,
      limitBytes,
    };
  } catch {
    return unavailable("task_diff_unreadable");
  }
}

/**
 * 清单里点开的那一个文件。
 *
 * 为什么不在前端把整份 diff 切开就算了：整份是**带上限**读的（默认 1 MB），大改动里排在
 * 后面的文件在那份文本里根本不存在，切出来是空的。单独读一次，谁都不会落空。
 */
export async function taskBranchFileDiff(
  repoPath: string,
  task: ChangeScopeTask,
  path: string,
  origPath: string | null = null,
  limitBytes = DIFF_LIMIT_BYTES,
): Promise<TaskFileDiffResult> {
  const repo = expandHome(repoPath);
  const scope = await taskChangeScope(repo, task);
  if (!scope.ok) return fileDiffUnavailable(path, origPath, scope.reason, limitBytes);
  try {
    return await rangeFileDiff(repo, scope.base, scope.head, path, origPath, limitBytes);
  } catch {
    return fileDiffUnavailable(path, origPath, "task_diff_unreadable", limitBytes);
  }
}

/** 验收后原任务分支/worktree 已清理，按冻结的准确 commit 区间读取合并结果。 */
export async function acceptedCommitDiff(
  repoPath: string,
  branch: string,
  baseCommit: string,
  mergeCommit: string,
  limitBytes = DIFF_LIMIT_BYTES,
): Promise<TaskDiffResult> {
  const repo = expandHome(repoPath);
  const sourceBranch = `${branch}@${baseCommit.slice(0, 8)}`;
  const targetBranch = `${branch}@${mergeCommit.slice(0, 8)}`;
  const empty = (reason: string): TaskDiffResult => ({
    available: false,
    sourceBranch,
    targetBranch,
    mergeBase: baseCommit,
    diff: "",
    files: [],
    truncated: false,
    limitBytes,
    reason,
  });
  if (!(await isGitRepo(repo))) return empty("not_git_repo");
  try {
    const [{ stdout: numstat }, diff] = await Promise.all([
      exec("git", ["-C", repo, "diff", "--numstat", "-z", baseCommit, mergeCommit], { maxBuffer: 16 * 1024 * 1024 }),
      cappedGitStdout(repo, ["diff", "--no-ext-diff", "--no-color", "--unified=3", baseCommit, mergeCommit], limitBytes),
    ]);
    return {
      available: true,
      sourceBranch,
      targetBranch,
      mergeBase: baseCommit,
      diff: diff.text,
      files: parseNumstat(numstat),
      truncated: diff.truncated,
      limitBytes,
    };
  } catch {
    return empty("accepted_snapshot_unreadable");
  }
}

/** 已验收任务的单文件 diff——清单来自 `acceptedCommitDiff`，点开时按同一段 commit 区间读。 */
export async function acceptedCommitFileDiff(
  repoPath: string,
  baseCommit: string,
  mergeCommit: string,
  path: string,
  origPath: string | null = null,
  limitBytes = DIFF_LIMIT_BYTES,
): Promise<TaskFileDiffResult> {
  const repo = expandHome(repoPath);
  if (!(await isGitRepo(repo))) return fileDiffUnavailable(path, origPath, "not_git_repo", limitBytes);
  try {
    return await rangeFileDiff(repo, baseCommit, mergeCommit, path, origPath, limitBytes);
  } catch {
    return fileDiffUnavailable(path, origPath, "accepted_snapshot_unreadable", limitBytes);
  }
}
