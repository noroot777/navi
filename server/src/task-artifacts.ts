import { stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { eq } from "drizzle-orm";
import { db } from "./db/index.js";
import { projects, tasks } from "./db/schema.js";
import { execFileText as exec } from "./exec.js";
import type { WorkspaceRoot } from "./file-browser.js";
import { readFileGitStatus } from "./file-git-status.js";
import { acceptedChangedPaths, taskBranchChangedPaths, type ChangedPaths } from "./git-diff.js";
import { directEvidence, type DirectVerdict } from "./task-artifact-direct.js";
import { pathLens } from "./task-artifact-paths.js";
import { concurrentRivals, type Rivals } from "./task-artifact-rivals.js";
import { kindOf, scanIgnoredArtifacts, type ArtifactKind } from "./task-artifact-scan.js";
import { committedInWindows, resolveArtifactScope, type CommitEvidence } from "./task-artifact-scope.js";
import { checkBranchVersions, checkCommitVersions, type CommitVersionCheck, type VersionCheck } from "./task-artifact-version.js";
import { windowHit } from "./task-artifact-windows.js";
import { CHANGE_SCOPE_FAILURE_TEXT } from "./task-change-scope.js";

// 「这个任务做出来的、值得看一眼的东西」——图片、网页、音视频、PDF、文档。先从各处把线索攒齐
// （`gatherClues`），再逐条下结论（`readTaskArtifacts` 里的 `judge`）。
//
// 线索按硬度从高到低：
//   1. 目录独占（任务自己的 worktree）：在里面就是它的，不问时间——后台渲染可以在回合收尾很久
//      以后才落盘；
//   2. 亲手写下、一字未变（task-artifact-direct.ts）；
//   3. 任务分支的差异；验收后分支清理了，就读验收时冻结的那一段。git 证明这个文件是它改的，磁盘上
//      现在这份已经不是那一版时照样列，标 `revised`；
//   4. 只有时间对得上（task-artifact-windows.ts）：**一律只是候选**，哪怕那一刻看上去只有它在跑。
//      任务能起 navi 管不到的后台进程，「没看到别人」推不出「没有别人」（用户 2026-11-04 拍板）。
//
// 已验收的任务不走第 4 条里**估出来的**那些区间：它的工作区随验收删掉了，在主仓里按那几段时间去找，
// 找到的是别人的东西；它交付了什么，第 3 条已经说全了。
//
// mtime 只在共享目录上有意义：建 worktree 是一次检出，仓库里每个文件的 mtime 都等于开工那一刻。

export type { ArtifactKind };
/** 它现在是什么状态，跟归属有多硬无关。 */
export type ArtifactOrigin = "working" | "committed" | "ignored";
export type ArtifactScopeKind = "exclusive" | "shared";
/** `exact` = 有上面 1～3 的证据；`approx` = 候选，原因见 `doubt`。 */
export type ArtifactConfidence = "exact" | "approx";
/**
 * 候选为什么拿不准：
 *   - `estimated`  只落在估出来的区间里（会话寿命、没收尾的回合）；
 *   - `concurrent` 只按时间认的，而且那一刻还有别的任务在跑（是谁见 `alongside`）；
 *   - `timed`      只按时间认的（多半是命令生成的）；
 *   - `version`    区间里有提交动过它，但磁盘上现在这份不是那几次落下的；
 *   - `contested`  它和别的任务亲手写下过一模一样的内容。
 */
export type ArtifactDoubt = "estimated" | "concurrent" | "timed" | "version" | "contested";

export interface TaskArtifact {
  /** 相对工作区根、posix 分隔符——跟文件树、文件查看器用的是同一个主键。 */
  path: string;
  name: string;
  dir: string;
  kind: ArtifactKind;
  size: number;
  mtime: string | null;
  origin: ArtifactOrigin;
  confidence: ArtifactConfidence;
  doubt?: ArtifactDoubt;
  /** `doubt=concurrent` 时，那一刻也在跑的任务标题。 */
  alongside?: string[];
  /** 开工前就有、它只是改过（不是新做出来的）。 */
  edited?: true;
  /** 是它做的，但磁盘上现在这份后来又被改过。 */
  revised?: true;
  /** 核对不了磁盘上现在这份是不是它那一版。 */
  unverified?: true;
}

export interface TaskArtifactsResult {
  artifacts: TaskArtifact[];
  /** 撞上条数上限，后面还有没列出来的。 */
  truncated: boolean;
  /** 任务第一次开跑的时刻。null = 没跑过。 */
  since: string | null;
  scope: ArtifactScopeKind;
  /** 读成了，但清单可能不全或不准的原因。空清单和「什么都没做出来」长得一样，所以必须说出来。 */
  incomplete: string[];
  /** 某一路线索读失败了（git 不可用之类）。不致命，只是那一档可能缺东西。 */
  error: string | null;
}

const MAX_ARTIFACTS = 400;

/** 查看者无权查看的那个项目里的任务，只说有，不说是谁。 */
const HIDDEN_RIVAL = "另一个你无权查看的任务";

/** 一条路径攒下的全部线索。攒齐再判：一条提交过的产物现在又有别人的未提交改动，两样都要知道。 */
interface Clue {
  origins: Set<ArtifactOrigin>;
  /** 任务分支（或验收时冻结的那一段）里有它。 */
  proven: boolean;
  /** 运行区间里动过它的那几次提交。 */
  commits: readonly CommitEvidence[];
  /** 有线索说它是这个任务新建的。 */
  fresh: boolean;
}

/** 面板走到这里的每一路都可能读不成：记一句、拿兜底值接着走，不让整块变成一条红字。 */
type Attempt = <T>(what: string, run: () => Promise<T>, fallback: T) => Promise<T>;

/** 这几条里哪些被 .gitignore 挡着（一条都没有时 check-ignore 以 1 退出，也走 catch）。 */
async function ignoredAmong(rootPath: string, paths: readonly string[]): Promise<Set<string>> {
  if (!paths.length) return new Set();
  return exec("git", ["-C", rootPath, "check-ignore", "-z", "--stdin"], { input: paths.map((path) => `${path}\0`).join("") })
    .then(({ stdout }) => new Set(stdout.split("\0").filter(Boolean)), () => new Set());
}

/** 工作区根在仓库里的相对位置：git 报的路径出自仓库根，而工作区可以是仓库的某个子目录。 */
const prefixOf = (rootPath: string) => exec("git", ["-C", rootPath, "rev-parse", "--show-prefix"])
  .then(({ stdout }) => stdout.replace(/\r?\n$/, ""), () => "");

/** 有记录可比、却没读成的原因；本来就没有任务分支、没有验收记录的不算失败，返回 null。 */
function whyUnread(reason: string | undefined): string | null {
  switch (reason) {
    case undefined: case "not_git_repo": case "no_own_workspace": case "source_branch_missing": case "no_accepted_snapshot":
      return null;
    case "task_diff_unreadable": return "读不出任务分支的改动";
    default: return CHANGE_SCOPE_FAILURE_TEXT[reason as keyof typeof CHANGE_SCOPE_FAILURE_TEXT] ?? "读不出任务的提交";
  }
}

/** 从 git 状态、提交、文件系统三处把候选路径和它们的线索攒齐。 */
async function gatherClues(root: WorkspaceRoot, prefix: string, sources: {
  /** 任务分支（或验收快照）动过的文件，`available=false` = 没有可比的。 */
  changed: ChangedPaths;
  windows: Parameters<typeof committedInWindows>[1];
  /** 工作区状态、被忽略的文件自己不带归属，先得有「在这个目录里干过活」这一条才算数。 */
  worked: boolean;
  written: readonly string[];
  focus: readonly string[];
}, attempt: Attempt, incomplete: string[]): Promise<Map<string, Clue>> {
  const clues = new Map<string, Clue>();
  const remember = (path: string | null, origin: ArtifactOrigin, fresh: boolean, evidence: Partial<Clue> = {}) => {
    if (!path || !kindOf(path)) return;
    const clue = clues.get(path) ?? { origins: new Set(), proven: false, commits: [], fresh: false };
    clue.origins.add(origin);
    clues.set(path, { ...clue, ...evidence, fresh: clue.fresh || fresh });
  };
  const written = new Set(sources.written);
  const relocate = (path: string) => (path.startsWith(prefix) ? path.slice(prefix.length) : null);

  if (root.gitRepo && (sources.worked || written.size)) {
    await attempt("读工作区改动", async () => {
      // 不设上限：里面大半是源码，先截断再挑产物，要找的那几个可能正好在后面。
      const status = await readFileGitStatus(root.path, Infinity);
      if (status.error) throw new Error(status.error);
      for (const { path, kind } of status.changes) {
        if (!sources.worked && !written.has(path)) continue;
        if (kind !== "deleted") remember(path, "working", kind === "added" || kind === "untracked");
      }
    }, undefined);
  }
  if (sources.changed.available) {
    for (const path of sources.changed.paths) {
      remember(relocate(path), "committed", sources.changed.added.has(path), { proven: true });
    }
  } else if (root.gitRepo && sources.windows.length) {
    await attempt("读运行期间的提交", async () => {
      const found = await committedInWindows(root.path, sources.windows);
      incomplete.push(...found.incomplete);
      for (const [path, commits] of found.commits) {
        remember(relocate(path), "committed", commits.some((commit) => commit.added), { commits });
      }
    }, undefined);
  }
  if (sources.worked) {
    await attempt("读被忽略的文件", async () => {
      const scan = await scanIgnoredArtifacts(root.path, root.gitRepo, sources.windows, sources.focus);
      incomplete.push(...scan.incomplete);
      for (const path of scan.paths) remember(path, "ignored", true);
    }, undefined);
  }
  // 亲手写下的不靠上面几路找：扫描有预算、按时间筛，而这条证据两样都不吃。
  const unseen = [...written].filter((path) => !clues.has(path));
  const ignored = root.gitRepo ? await ignoredAmong(root.path, unseen) : new Set(unseen);
  // 没被忽略、也没有改动：仓库里本来就有它，写过之后又跟原来一样。
  for (const path of unseen) remember(path, ignored.has(path) ? "ignored" : "committed", ignored.has(path));
  return clues;
}

type Verdict = Pick<TaskArtifact, "doubt" | "alongside" | "revised" | "unverified">;

export async function readTaskArtifacts(
  taskId: string,
  root: WorkspaceRoot,
  /** 查看者看得见的项目，null = 不设限。只管展示：看不见的任务照样算「当时也在跑」，只是不报标题。 */
  visibleProjects: ReadonlySet<string> | null,
): Promise<TaskArtifactsResult> {
  const task = (await db.select().from(tasks).where(eq(tasks.id, taskId))).at(0);
  if (!task) return { artifacts: [], truncated: false, since: null, scope: "shared", incomplete: [], error: null };
  const problems: string[] = [];
  const incomplete: string[] = [];
  const attempt: Attempt = (what, run, fallback) => run().catch((error) => {
    problems.push(`${what}失败：${error instanceof Error ? error.message : String(error)}`);
    return fallback;
  });

  const lens = pathLens();
  const scope = await resolveArtifactScope(task, root, lens);
  const { exclusive, owners } = scope;
  const project = (await db.select().from(projects).where(eq(projects.id, task.projectId))).at(0);
  let changed: ChangedPaths = { available: false, paths: [], added: new Set(), blobs: new Map() };
  let settled = false;
  if (root.gitRepo && project?.repoPath) {
    changed = await taskBranchChangedPaths(project.repoPath, task);
    if (!changed.available) {
      const accepted = await acceptedChangedPaths(project.repoPath, task);
      settled = accepted.available;
      const unread = whyUnread(changed.reason) ?? whyUnread(accepted.reason);
      if (settled) changed = accepted;
      else if (unread) incomplete.push(`${unread}，已提交的只能按运行时间找`);
    }
  }
  const windows = settled ? scope.windows.filter((window) => !window.approx) : scope.windows;
  if (!settled) incomplete.push(...scope.gaps);

  // 共享目录上才需要的两样：亲手写下的直接证据、那一刻还有哪些任务在跑（只用来说明）。
  const direct = exclusive ? null : await attempt("读任务亲手写下的文件",
    () => directEvidence(root, owners.map((owner) => owner.id), lens), null);
  const rivals: Rivals | null = exclusive ? null : await attempt("读同一时间在跑的任务",
    () => concurrentRivals(task, { owners, windows }, root, lens), null);
  const written = new Set(direct?.ownPaths);
  const prefix = root.gitRepo ? await prefixOf(root.path) : "";
  const clues = await gatherClues(root, prefix, {
    changed, windows, worked: exclusive || windows.length > 0, written: [...written], focus: direct?.focus ?? [],
  }, attempt, incomplete);

  const files = (await Promise.all([...clues].map(async ([path, clue]) => {
    const info = await stat(join(root.path, path)).catch(() => null);
    return info?.isFile() ? [{ path, clue, size: info.size, mtime: info.mtimeMs }] : []; // 已删除 / 已改名的旧路径
  }))).flat();

  // 磁盘上这份是不是它那一版。独占目录里磁盘上这份就是它的，不用核。
  const [verdicts, versions, landed] = exclusive
    ? [new Map<string, DirectVerdict>(), new Map<string, VersionCheck>(), new Map<string, CommitVersionCheck>()]
    : await Promise.all([
      Promise.all(files.map(async ({ path }) => [path, await direct?.judge(path) ?? null] as const)).then((pairs) => new Map(pairs)),
      checkBranchVersions(root.path, new Map(files
        .filter(({ clue }) => clue.proven)
        .map(({ path }) => [path, changed.blobs.get(prefix + path) ?? null]))),
      checkCommitVersions(root.path, new Map(files
        .filter(({ clue }) => clue.commits.length)
        .map(({ path, clue }) => [path, clue.commits]))),
    ]);

  const nameRival = (id: string) => {
    const known = rivals!.titles.get(id);
    // `== null` 连 undefined 一起按不设限算：不过类型检查的脚本会漏传这个参数。
    return known && (visibleProjects == null || visibleProjects.has(known.projectId)) ? known.title : HIDDEN_RIVAL;
  };
  /** 现在这份正是别的任务亲手写下的、没列进来的条数。 */
  let claimed = 0;
  /** 这一条怎么算；null = 不是它的，不列。 */
  const judge = ({ path, clue, mtime }: (typeof files)[number]): Verdict | null => {
    const verdict = verdicts.get(path);
    if (exclusive || verdict === "mine") return {};
    if (clue.proven) {
      const version = versions.get(path);
      if (version === "match") return {};
      return version === "mismatch" ? { revised: true } : { unverified: true };
    }
    if (verdict === "contested") return { doubt: "contested" };
    if (verdict === "theirs") {
      // 只数本来会列进来的：本来就不沾的，说「没列」只是添乱。
      if (clue.commits.length || windowHit(mtime, windows)) claimed += 1;
      return null;
    }
    // 只剩时间可问。现在这一版落下的时刻：对得上的那次提交；没有提交动过它、或者还有没提交的改动，
    // 才看 mtime（提交过又对不上的，mtime 是检出、合并留下的，不说明什么）。
    const version = landed.get(path);
    const commit = typeof version === "object" ? version : null;
    const byTime = !clue.commits.length || clue.origins.has("working") ? windowHit(mtime, windows) : null;
    const hit = commit ? (commit.exact ? "exact" : "approx") : byTime;
    if (!hit) {
      // 它动过这个文件，可现在这份对不上它那一版：不从清单上抹掉，也不冒充。
      if (!clue.commits.length && !written.has(path)) return null;
      return version === "unknown" || verdict === "unread" ? { doubt: "version", unverified: true } : { doubt: "version" };
    }
    if (hit === "approx") return { doubt: "estimated" };
    const present = [...new Set(rivals?.at(commit?.at ?? mtime).map(nameRival))];
    return present.length ? { doubt: "concurrent", alongside: present } : { doubt: "timed" };
  };

  const artifacts = files.flatMap((file): TaskArtifact[] => {
    const verdict = judge(file);
    if (!verdict) return [];
    const { path, clue, size, mtime } = file;
    return [{
      path,
      name: basename(path),
      dir: path.split("/").slice(0, -1).join("/"),
      kind: kindOf(path)!,
      size,
      mtime: new Date(mtime).toISOString(),
      origin: (["working", "committed", "ignored"] as const).find((origin) => clue.origins.has(origin))!,
      confidence: verdict.doubt ? "approx" : "exact",
      ...verdict,
      ...(clue.fresh ? {} : { edited: true }),
    }];
  });

  const estimated = artifacts.filter((artifact) => artifact.doubt === "estimated").length;
  if (estimated) incomplete.push(`有 ${estimated} 个是按估出来的时间段认的，可能混进别人做的东西`);
  if (claimed) incomplete.push(`有 ${claimed} 个文件现在这份是别的任务亲手写下的，没列在这里`);

  // 新的排前面。超过条数上限时先留确定的——一堆候选不能把真东西挤出清单——留下来的再按新旧排。
  const newest = (a: TaskArtifact, b: TaskArtifact) => Date.parse(b.mtime!) - Date.parse(a.mtime!)
    || a.path.localeCompare(b.path, "zh-Hans-CN", { numeric: true, sensitivity: "base" });
  const kept = artifacts
    .sort((a, b) => Number(a.confidence === "approx") - Number(b.confidence === "approx") || newest(a, b))
    .slice(0, MAX_ARTIFACTS)
    .sort(newest);

  return {
    artifacts: kept,
    truncated: artifacts.length > kept.length,
    since: scope.firstRunAt,
    scope: exclusive ? "exclusive" : "shared",
    incomplete,
    error: problems.join("；") || null,
  };
}
