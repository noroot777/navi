import { constants } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { basename, join, relative, resolve, sep } from "node:path";
import { eq } from "drizzle-orm";
import { db } from "./db/index.js";
import { projects, sessions, tasks } from "./db/schema.js";
import { copyWithRefs, placeOf, type Place, type Source } from "./deliverable-copy.js";
import { fileDigest } from "./file-digest.js";
import { pathLens } from "./path-lens.js";
import { RUNS_DIR, UPLOADS_DIR } from "./paths.js";
import { expandHome, isInsidePath } from "./platform.js";
import { isolatedWorkspaceOwner } from "./task-workspace.js";
import { readableRunPath } from "./transcript.js";

// 成品交出来那一刻，它的地址就定死了，以后打开、下载、预览都只认这个地址：
//   · 在项目目录里的（没用独立工作区的任务）：就是原文件，不另存。
//   · 在任务自己工作区里的、项目外面的：当场存一份到这个任务的运行目录里。工作区验收后会清掉，外面的
//     文件随时会被挪走，存下的这一份跟着任务走，删任务时一起删，接力时一起带。
// 所以读的时候不用再推「合并后的那一份在哪」，也就不会打开碰巧同名的另一个文件。
//
// 每存一版都是一个新目录，存完整了才写进记录，写成了再清掉记录里没有的：停在哪一步，记录指着的都是完整的一版。

type Task = typeof tasks.$inferSelect;

/** 存下来的（或者就在原处的）那一版。 */
export type Version = {
  /** 地址里的那一段，同一个文件再交一次也不变。 */
  key: string;
  /** 存在哪个目录里（`runs/<任务>/delivered/` 下的名字）；没另存的没有它，文件就在 `inPlace` 里。 */
  dir?: string;
  inPlace?: string;
  /** 相对那个目录，posix 分隔符。 */
  path: string;
  size: number;
  /** 文件当时的修改时间；从副本、提交里找回来的不知道，是 null。 */
  mtime: string | null;
  digest: string | null;
  /** 连同引用到的文件一起算的指纹；算不全的是 null。 */
  print: string | null;
  /** 引用到的文件没能都存下来。 */
  partial?: true;
};

/** 写的那个路径指的是哪个文件。 */
export type Spot = {
  /** 同一个文件只有一个：任务工作区里的不写死目录，工作区重建过、接力到别的机器也认得出是它。 */
  ref: string;
  abs: string;
  /** 它属于哪个目录；都不属于的是空串。 */
  root: string;
  /** 相对 `root`；不属于哪个目录的是空串。 */
  rel: string;
  inPlace: boolean;
};

/** 审查那一轮留下的证据。按形状认：数据目录搬过家，老任务的回复里写的还是搬家前的位置。 */
const REVIEW_EVIDENCE = /[/\\]runs[/\\][^/\\]+[/\\](?:free-)?review[/\\]/;

/** navi 自己建的任务工作区：`<仓库>/.worktrees/<任务>/<相对路径>`。 */
const WORKTREE = /^(.*[/\\]\.worktrees[/\\]([^/\\]+))(?:[/\\](.+))?$/;

const posix = (path: string) => path.split(sep).join("/");
/** 存在任务运行目录里的哪一层。 */
export const DELIVERED_DIR = "delivered";
const storeDir = (taskId: string) => join(RUNS_DIR, taskId, DELIVERED_DIR);

/** 那一版在磁盘上的目录。 */
export const versionRoot = (taskId: string, { inPlace, dir }: Version) => inPlace ?? readableRunPath(join(storeDir(taskId), dir!));

/** 只留记录里有的那几版。 */
export async function sweepVersions(taskId: string, kept: (Version | undefined)[]): Promise<void> {
  const dirs = new Set(kept.map((version) => version?.dir));
  for (const name of await readdir(storeDir(taskId)).catch(() => [])) {
    if (!dirs.has(name)) await rm(join(storeDir(taskId), name), { recursive: true, force: true }).catch(() => {});
  }
}

/** 按这个任务的位置认路径、存文件。 */
export async function deliverableSite(task: Task) {
  const { canonical } = pathLens();
  const [project] = await db.select().from(projects).where(eq(projects.id, task.projectId));
  const repo = project?.repoPath ? await canonical(project.repoPath) : null;
  // Bot 的沙箱只让它读自己的目录和看得见的项目。成品是 navi 替它去读、去存的，所以只收它自己目录里的，引用到的文件
  // 也一样，不然写一份报告就能把沙箱外的内容带进来。
  const readable = (abs: string) => !project?.botId || (!!repo && isInsidePath(repo, abs, sep));
  const internal = await Promise.all([UPLOADS_DIR, RUNS_DIR].map(canonical));
  // 仓库自己就在某个任务的工作区里：那一层不是「任务工作区」，是仓库所在的地方。
  const treeOf = (path: string) => {
    const match = WORKTREE.exec(path);
    return match && !(repo && isInsidePath(match[1]!, repo, sep)) ? { dir: match[1]!, id: match[2]!, rest: match[3] ?? "" } : null;
  };
  // 哪几个任务的工作区算它的：自己的、跟着干活的那个、团队里的人的。别的任务的是在引用，不是交付。
  const mine = new Set([task.id, await isolatedWorkspaceOwner(task), task.parentId]);
  for (const { cwd } of await db.select({ cwd: sessions.cwd }).from(sessions).where(eq(sessions.taskId, task.id))) {
    if (cwd) mine.add(treeOf(resolve(expandHome(cwd)))?.id ?? null);
  }
  if (task.mode === "team") for (const { id } of await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.parentId, task.id))) mine.add(id);

  /** 写的是哪个文件，相对路径按 `cwd` 算（写的是绝对路径、跟工作目录无关的，不用给）。附件、审查证据、别的任务的工作区不算成品，给 null。 */
  async function spotOf(raw: string, cwd?: string): Promise<Spot | null> {
    const written = expandHome(raw.trim());
    if (!written || written.startsWith("~")) return null;
    const [abs, base] = await Promise.all([canonical(cwd ? resolve(expandHome(cwd), written) : written), cwd ? canonical(cwd) : null]);
    if (REVIEW_EVIDENCE.test(abs) || !readable(abs) || internal.some((dir) => isInsidePath(dir, abs, sep))) return null;
    const tree = treeOf(abs);
    if (tree) {
      if (!mine.has(tree.id) || !tree.rest) return null;
      // 工作区换过位置（项目搬了家、从别的机器接过来）：回复里写的还是老位置。
      const here = base && treeOf(base);
      const root = here && here.id === tree.id ? here.dir : tree.dir;
      return { ref: `${tree.id}:${posix(tree.rest)}`, abs: join(root, tree.rest), root, rel: posix(tree.rest), inPlace: false };
    }
    for (const dir of [repo, base && !treeOf(base) ? base : null]) {
      if (!dir || abs === dir || !isInsidePath(dir, abs, sep)) continue;
      const rel = posix(relative(dir, abs));
      return { ref: dir === repo ? `repo:${rel}` : abs, abs, root: dir, rel, inPlace: true };
    }
    return { ref: abs, abs, root: "", rel: "", inPlace: false };
  }

  /** 引用到的文件都从 `size` 过一遍才取，能不能读在这里问；主文件在 `spotOf` 里问过了。 */
  const disk: Source = {
    async size({ abs }) {
      const info = await stat(abs).catch((error: NodeJS.ErrnoException) => {
        if (NO_SUCH_FILE.has(error.code ?? "")) return null;
        throw error;
      });
      if (!info?.isFile()) return null;
      if (!readable(await canonical(abs))) throw new Error(`不在能读的范围里：${abs}`);
      return info.size;
    },
    take: ({ abs }, dest) => clone(abs, dest),
  };

  /**
   * 定下这一版；文件不在是 null。给了 `lost`（老任务头一次补记），不在时再找它那时候的样子：`lost` 说的那份会话里
   * 存过的副本，再到它合并进去的那个提交。
   */
  async function keep(spot: Spot, lost?: () => Promise<string | null>): Promise<Version | null> {
    const key = createHash("sha256").update(spot.ref).digest("hex").slice(0, 12);
    const info = await stat(spot.abs).catch(() => null);
    if (info && !info.isFile()) return null;
    const main = placeOf(spot.abs, spot.root);
    if (info && spot.inPlace) {
      const { print } = await copyWithRefs(disk, main, spot.root, null).catch(() => ({ print: null }));
      return { key, inPlace: spot.root, path: spot.rel, size: info.size, mtime: info.mtime.toISOString(), digest: await fileDigest(spot.abs), print };
    }
    const copy = !info && lost ? await lost() : null;
    const source = info ? disk : copy ? copySource(copy) : lost && repo ? await mergedSource(repo, spot) : null;
    if (!source) return null;
    const home = storeDir(task.id);
    await mkdir(home, { recursive: true });
    const dir = await mkdtemp(join(home, `${key}-`));
    try {
      const { print, partial } = await copyWithRefs(source, main, spot.root, dir);
      const file = join(dir, main.rel);
      if (info) await utimes(file, info.atime, info.mtime);
      const kept = await stat(file);
      return { key, dir: basename(dir), path: main.rel, size: kept.size, mtime: info?.mtime.toISOString() ?? null, digest: await fileDigest(file), print, ...(partial ? { partial: true as const } : {}) };
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }
  return { repo, spotOf, keep };
}

/** 支持的文件系统上是克隆，不占地方。 */
const clone = (from: string, dest: string) => copyFile(from, dest, constants.COPYFILE_FICLONE);

/** 从正文里挑出来的一串，本来就不是文件：没有，或者根本不能当文件名。 */
const NO_SUCH_FILE = new Set(["ENOENT", "ENOTDIR", "ENAMETOOLONG", "EINVAL", "ERR_INVALID_ARG_VALUE"]);

const copySource = (file: string): Source => ({ size: async () => null, take: (_place, dest) => clone(file, dest) });

const git = (repo: string, args: string[]) => new Promise<Buffer>((done, fail) => {
  execFile("git", ["-C", repo, ...args], { encoding: "buffer", maxBuffer: 512 * 1024 * 1024, windowsHide: true }, (error, out) => (error ? fail(error) : done(out)));
});

/** 老任务：交的时候还没有「存一份」，工作区已经清掉了。它合并进去的那个提交里、确实是它改的那一份才算。 */
async function mergedSource(repo: string, { ref, rel, root }: Spot): Promise<Source | null> {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, ref.slice(0, Math.max(0, ref.indexOf(":")))));
  const merge = task?.acceptedMergeCommit;
  if (!merge || task.acceptedMergeMethod === "tagged" || task.acceptedMergeMethod === "no_commit") return null;
  const names = (args: string[]) => git(repo, args).then((out) => out.toString("utf8").split("\0").filter(Boolean), () => [] as string[]);
  // 任务自己先合了再点验收的，没有合并前的那个提交，从它开工的地方比。
  const base = task.acceptedBaseCommit ?? task.worktreeStartCommit ?? `${merge}^1`;
  if (!(await names(["diff", "--name-only", "-z", base, merge, "--", `:(literal)${rel}`])).includes(rel)) return null;
  const sizes = new Map((await names(["ls-tree", "-r", "-l", "-z", merge])).map((line) => {
    const [head, name] = line.split("\t");
    return [name!, Number(head!.trim().split(/\s+/)[3])];
  }));
  const nameOf = (place: Place) => posix(relative(root, place.abs));
  return sizes.has(rel) ? {
    size: async (place) => sizes.get(nameOf(place)) ?? null,
    take: async (place, dest) => writeFile(dest, await git(repo, ["cat-file", "blob", `${merge}:${nameOf(place)}`])),
  } : null;
}
