import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { eq } from "drizzle-orm";
import { db } from "./db/index.js";
import { tasks } from "./db/schema.js";
import { taskFileRoot, type WorkspaceRoot } from "./file-browser.js";
import { pathLens, type PathLens } from "./path-lens.js";
import { RUNS_DIR, UPLOADS_DIR } from "./paths.js";
import { expandHome, isInsidePath } from "./platform.js";
import { taskTargetsBranch } from "./task-branch-plan.js";
import { isolatedWorkspaceOwner } from "./task-workspace.js";

// 成品的路径怎么认：工作目录里的记相对路径（文件查看器用的同一个主键，验收后工作区清掉了还能拿它
// 去仓库里找），外面的记绝对路径。交清单的那一头和面板读的这一头用同一套，同一个文件才只出现一次。
//
// 团队的成员可能各有各的工作目录：同一个相对路径在每个目录里是不同的文件，所以谁交的就按谁的目录认。

type Task = typeof tasks.$inferSelect;

/** 一个任务的工作目录。 */
export type Home = {
  task: Task;
  root: WorkspaceRoot;
  /** 归一后的 root.path。 */
  base: string;
  /** 它自己的工作区已经清掉了，看的是合并进去的那个目录。 */
  cleaned: boolean;
};

export type Place = {
  /** 工作目录里的是相对路径（posix 分隔符，相对 `home`），外面的是绝对路径。 */
  path: string;
  abs: string;
  outside: boolean;
  /** 写的是「这个任务自己的工作目录里的它」，不是仓库里某个绝对路径。 */
  own: boolean;
  home: Home;
};

/** navi 自己建的任务工作区：`<仓库>/.worktrees/<任务>/<相对路径>`。 */
const WORKTREE = /[/\\]\.worktrees[/\\]([^/\\]+)[/\\](.+)$/;

/** 审查那一轮留下的证据。按形状认：数据目录搬过家，老任务的回复里写的还是搬家前的位置。 */
const REVIEW_EVIDENCE = /[/\\]runs[/\\][^/\\]+[/\\](?:free-)?review[/\\]/;

const resolveIn = (base: string, raw: string): string | null => {
  const written = expandHome(raw.trim());
  return !written || written.startsWith("~") ? null : resolve(base, written);
};

/** 按一个任务的工作目录认路径。认不了的给 null：附件和审查证据、别的任务的工作区。 */
async function placerFor(home: Home, lens: PathLens, internal: readonly string[]): Promise<(raw: string) => Promise<Place | null>> {
  const { task, base } = home;
  const mine = new Set([task.id, await isolatedWorkspaceOwner(task)]);
  // 工作目录自己就在一个任务工作区里（跟着别的任务的目录干活）：那个目录也是它的。
  const host = WORKTREE.exec(join(base, "x"))?.[1];
  if (host) mine.add(host);
  return async (raw) => {
    const target = resolveIn(base, raw);
    if (!target) return null;
    const abs = await lens.canonical(target);
    if (REVIEW_EVIDENCE.test(abs) || internal.some((dir) => isInsidePath(dir, abs, sep))) return null;
    const worktree = WORKTREE.exec(abs);
    if (worktree && !mine.has(worktree[1]!)) return null;
    if (abs !== base && isInsidePath(base, abs, sep) && !(worktree && !host)) {
      return { path: relative(base, abs).split(sep).join("/"), abs, outside: false, own: !isAbsolute(expandHome(raw.trim())) || !!worktree, home };
    }
    // 自己的工作区已经清掉、看的是仓库：同一条相对路径就是合并后的那一份。
    if (worktree) return { path: worktree[2]!.split(sep).join("/"), abs: join(base, worktree[2]!), outside: false, own: true, home };
    return { path: abs, abs, outside: true, own: false, home };
  };
}

const isCleaned = async (task: Task, root: WorkspaceRoot) => root.source === "repo" && root.gitRepo && !!await isolatedWorkspaceOwner(task);

/**
 * 这个任务（带上团队成员）的成品都在哪儿找。`locate(谁写的, 写的什么)`：先按写它的那个任务的目录认；
 * 写的是绝对路径、落在另一个成员的工作区里，就归到那个成员名下。
 */
export async function deliverableFinder(task: Task, root: WorkspaceRoot) {
  const lens = pathLens();
  const internal = await Promise.all([UPLOADS_DIR, RUNS_DIR].map(lens.canonical));
  const main: Home = { task, root, base: await lens.canonical(root.path), cleaned: await isCleaned(task, root) };
  const homes = new Map<string, Home>([[task.id, main]]);
  const crew = task.mode === "team" ? await db.select().from(tasks).where(eq(tasks.parentId, task.id)) : [];
  for (const member of crew) {
    const own = await taskFileRoot(member.id);
    const cleaned = !!own && await isCleaned(member, own);
    // 工作区清掉了的，成果在它合进去的那个分支上：合进调度台分支的看调度台的目录，别的看仓库
    // （taskFileRoot 给的就是，打开文件走的也是它）。
    const intoMain = cleaned && !!root.branch && taskTargetsBranch(member, root.branch);
    const at = own && !intoMain ? own : root;
    homes.set(member.id, { task: member, root: at, base: await lens.canonical(at.path), cleaned });
  }
  const placers = new Map(await Promise.all([...homes].map(async ([id, home]) => [id, await placerFor(home, lens, internal)] as const)));

  return {
    main,
    /** 本任务打头，后面是成员。 */
    homes: [...homes.values()],
    async locate(writer: string, raw: string): Promise<Place | null> {
      const home = homes.get(writer);
      const target = home && resolveIn(home.base, raw);
      if (!target) return null;
      const owner = WORKTREE.exec(await lens.canonical(target))?.[1];
      if (owner && owner !== writer && homes.has(owner)) return placers.get(owner)!(target);
      const place = await placers.get(writer)!(raw);
      // 在它自己的目录外面，但就在调度台的目录里。
      return place?.outside && home !== main ? await placers.get(task.id)!(target) ?? place : place;
    },
  };
}
