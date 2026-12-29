import { constants } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { eq } from "drizzle-orm";
import { kindOf } from "./artifact-kind.js";
import { db } from "./db/index.js";
import { projects, sessions, tasks } from "./db/schema.js";
import { resolveInRoot } from "./file-browser.js";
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
  /** 连同引用到的文件一起算的指纹；文件太大、太多算不全的是 null。 */
  print: string | null;
};

/** 写的那个路径指的是哪个文件。 */
export type Spot = {
  /** 同一个文件只有一个：任务工作区里的不写死目录，工作区重建过、接力到别的机器也认得出是它。 */
  ref: string;
  abs: string;
  root: string;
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
    if (REVIEW_EVIDENCE.test(abs) || internal.some((dir) => isInsidePath(dir, abs, sep))) return null;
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
    // Bot 的沙箱只让它读自己的目录和看得见的项目；替它把别处的文件存过来，就等于替它开了个口子。
    return project?.botId ? null : { ref: abs, abs, root: dirname(abs), rel: basename(abs), inPlace: false };
  }

  /**
   * 定下这一版；文件不在是 null。给了 `lost`（老任务头一次补记），不在时再找它那时候的样子：`lost` 说的那份会话里
   * 存过的副本，再到它合并进去的那个提交。
   */
  async function keep(spot: Spot, lost?: () => Promise<string | null>): Promise<Version | null> {
    const key = createHash("sha256").update(spot.ref).digest("hex").slice(0, 12);
    const info = await stat(spot.abs).catch(() => null);
    if (info && !info.isFile()) return null;
    if (info && spot.inPlace) {
      const print = await collect(diskSource(spot.root), spot.rel, null, spot.root).catch(() => null);
      return { key, inPlace: spot.root, path: spot.rel, size: info.size, mtime: info.mtime.toISOString(), digest: await fileDigest(spot.abs), print };
    }
    const copy = !info && lost ? await lost() : null;
    const source = info ? diskSource(spot.root) : copy ? copySource(copy) : lost && repo ? await mergedSource(repo, spot) : null;
    if (!source) return null;
    const home = storeDir(task.id);
    await mkdir(home, { recursive: true });
    const dir = await mkdtemp(join(home, `${key}-`));
    try {
      const print = await collect(source, spot.rel, dir);
      const file = join(dir, spot.rel);
      if (info) await utimes(file, info.atime, info.mtime);
      const kept = await stat(file);
      return { key, dir: basename(dir), path: spot.rel, size: kept.size, mtime: info?.mtime.toISOString() ?? null, digest: await fileDigest(file), print };
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }
  return { repo, spotOf, keep };
}

/** 存一份时从哪儿取：路径都相对同一个目录，posix 分隔符。 */
type Source = { size(rel: string): Promise<number | null>; take(rel: string, dest: string): Promise<void> };

/** 支持的文件系统上是克隆，不占地方。 */
const clone = (from: string, dest: string) => copyFile(from, dest, constants.COPYFILE_FICLONE);

const diskSource = (root: string): Source => ({
  size: async (rel) => {
    const info = await resolveInRoot(root, rel).then((path) => stat(path)).catch(() => null);
    return info?.isFile() ? info.size : null;
  },
  take: async (rel, dest) => clone(await resolveInRoot(root, rel), dest),
});

const copySource = (file: string): Source => ({ size: async () => null, take: (_rel, dest) => clone(file, dest) });

const git = (repo: string, args: string[]) => new Promise<Buffer>((done, fail) => {
  execFile("git", ["-C", repo, ...args], { encoding: "buffer", maxBuffer: 512 * 1024 * 1024, windowsHide: true }, (error, out) => (error ? fail(error) : done(out)));
});

/** 老任务：交的时候还没有「存一份」，工作区已经清掉了。它合并进去的那个提交里、确实是它改的那一份才算。 */
async function mergedSource(repo: string, { ref, rel }: Spot): Promise<Source | null> {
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
  return sizes.has(rel) ? {
    size: async (path) => sizes.get(path) ?? null,
    take: async (path, dest) => writeFile(dest, await git(repo, ["cat-file", "blob", `${merge}:${path}`])),
  } : null;
}

// ── 引用到的文件一起存 ────────────────────────────────────────────────────────
// 网页的样式、脚本、图片，文档里贴的图：少了它们，存下的那一份打开就是残的。

const MAX_FILES = 300;
const MAX_BYTES = 300 * 1024 * 1024;
const MAX_SCAN = 4 * 1024 * 1024;
const DOCUMENT = /\.(?:md|markdown)$/i;
const SCANNED = /\.(?:html?|css|svg|m?js|md|markdown)$/i;
const ASSET = /\.(?:css|m?js|json|woff2?|ttf|otf|csv|txt|vtt|srt|xml|wasm)$/i;
/** 文档里随口提到的源码、配置不算它的附件，数据和字幕算。 */
const ATTACHED = /\.(?:csv|txt|vtt|srt)$/i;
const isAsset = (path: string, from: string) => !!kindOf(path) || (DOCUMENT.test(from) ? ATTACHED : ASSET).test(path);

/** 正文里像文件引用的那些：引号、尖括号里的一整段，和两头都断开的一串。不分写法，在不在由来源答。 */
function refsIn(text: string, from: string): string[] {
  const found = new Set<string>();
  for (const [token] of [...text.matchAll(/(?<=["'`<])[^"'`<>\n]{1,400}(?=["'`>])/g), ...text.matchAll(/[^\s"'`()<>=,\\]+/g)]) {
    const ref = token.trim().replace(/^file:\/\/(?=\/)/i, "");
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(ref)) continue;
    let path = ref.replace(/[?#].*$/, "");
    try { path = decodeURIComponent(path); } catch { /* 本来就不是编码过的 */ }
    if (extname(path) && isAsset(path, from)) found.add(path);
  }
  return [...found];
}

const inside = (path: string) => {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "..") { if (!parts.pop()) return null; } else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/") || null;
};
const parentOf = (path: string) => path.split("/").slice(0, -1).join("/");

/**
 * 写法可能指的几个位置，近的在前：`/assets/x.js` 的根是哪一层，看哪一层真有它。脚本里的相对路径按页面算；
 * 文档里的链接按文档算、行内代码按根目录算，写的是工作区里的绝对路径也认（web 的 fileLinkTarget.ts）。
 */
function places(ref: string, from: string, page: string): (string | null)[] {
  if (!ref.startsWith("/")) return [...new Set([parentOf(from), DOCUMENT.test(from) ? "" : parentOf(page)])].map((dir) => inside(`${dir}/${ref}`));
  const tree = WORKTREE.exec(ref);
  if (tree) return [inside(tree[3] ?? "")];
  const dirs = parentOf(from).split("/").filter(Boolean);
  return [...dirs.map((_, index) => dirs.slice(0, dirs.length - index).join("/")), ""].map((dir) => inside(`${dir}${ref}`));
}

/** 存到 `dest`（`null` = 不存，文件就在 `root` 里）。返回这一整份的指纹，见 `Version.print`。 */
async function collect(source: Source, main: string, dest: string | null, root = dest!): Promise<string | null> {
  const taken = new Set<string>();
  const print = createHash("sha256");
  let whole = true;
  let bytes = 0;
  const take = async (path: string) => {
    taken.add(path);
    const file = join(root, path);
    if (dest) {
      await mkdir(dirname(file), { recursive: true });
      await source.take(path, file);
    }
    const digest = await fileDigest(file);
    whole &&= !!digest;
    print.update(`${path}\0${digest}\0`);
  };
  await take(main);
  const queue = [main];
  for (let from = queue.shift(); from; from = queue.shift()) {
    if (!SCANNED.test(from)) continue;
    const file = join(root, from);
    if ((await stat(file)).size > MAX_SCAN) { whole = false; continue; }
    const document = DOCUMENT.test(from);
    for (const ref of refsIn(await readFile(file, "utf8"), from)) {
      // 附录里的图要，附录再提到的别的文档不要：文档互相提来提去，一路跟下去就是整个文档库。
      if (document && from !== main && DOCUMENT.test(ref)) continue;
      for (const path of places(ref, from, main)) {
        if (path === null) continue;
        const size = taken.has(path) ? null : await source.size(path);
        if (size !== null) {
          if (taken.size >= MAX_FILES || (bytes += size) > MAX_BYTES) return null;
          await take(path);
          queue.push(path);
        }
        if (!document && taken.has(path)) break;
      }
    }
  }
  return whole ? print.digest("hex") : null;
}
