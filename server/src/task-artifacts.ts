import { stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { eq } from "drizzle-orm";
import { kindOf, type ArtifactKind } from "./artifact-kind.js";
import { db } from "./db/index.js";
import { sessionTurns, tasks } from "./db/schema.js";
import { deliverableFinder, type Place } from "./deliverable-paths.js";
import { execFileText as exec } from "./exec.js";
import type { WorkspaceRoot } from "./file-browser.js";
import { fileDigest } from "./file-digest.js";
import { resolveOpenableLocalPath } from "./local-open-routes.js";
import { UPLOADS_DIR } from "./paths.js";
import { generatedImages, replyFiles, savedCopy, type GeneratedImage, type ReplyFile } from "./reply-files.js";
import { taskTargetsBranch } from "./task-branch-plan.js";
import { parseDeliverables, type Deliverable } from "./task-deliverables.js";

// 「这个任务交出来的成品」。来源只有两个，都是任务自己说的：交付时列的清单（task-deliverables.ts），
// 和给用户的回复里给出的文件、图片（reply-files.ts）。**不从磁盘上的痕迹去推是谁做的**：命令写出来的
// 文件没有可靠的归属证据，而忘了说的那一个不出现，是用户接受的代价（2026-12-29）。
//
// 用户定下的口径（2026-12-29）：
//   · 交了清单就以清单为准（团队里各人按各人的清单）：到交清单那一回合为止，回复里给过的链接和图片不再
//     并进来；之后的回合里新给出的，跟没交清单的任务一样处理。
//   · 没给链接、只用行内代码单独写了一行的路径，算交给用户的。
//   · 模型直接画在对话里的图，那一回合另外交了文件就不列：多半是做成品用的草稿。
//   · 从回复里找文件是尽力而为，多列或漏列几个是用户接受的代价，不为猜得更准再加判断。
//   · 团队里只保证不打开错的文件，找不到就标「已不在」。

export interface TaskArtifact {
  /** 工作目录里的是相对路径——跟文件树、文件查看器用的是同一个主键；外面的是绝对路径。 */
  path: string;
  /** 在团队某个成员自己的工作目录里：`path` 是那边的，打开也要去那边。 */
  owner?: { taskId: string; title: string };
  name: string;
  dir: string;
  kind: ArtifactKind;
  size: number | null;
  mtime: string | null;
  /** 交付时写的那一句说明。 */
  note?: string;
  /** 交出来之后又改过 / 现在找不到了。 */
  state?: "changed" | "missing";
  /** 在工作目录外面，中间栏摊不开；`openable` = 本机程序能打开，否则只能去文件夹里看。 */
  outside?: { openable: boolean };
  /** 原图没了、或者在中间栏摊不开的地方，这是正文贴它那一刻存下的副本（附件名）。 */
  copy?: string;
}

type Candidate = Place & { kind: ArtifactKind; listed?: Deliverable; said?: ReplyFile & { taskId: string }; drawn?: GeneratedImage };

/** 说完那句话之后，收尾、落盘还会晚一点点。 */
const SETTLE_MS = 5000;

const git = (root: string, args: string[]) => exec("git", ["--no-optional-locks", "-C", root, ...args], { maxBuffer: 32 * 1024 * 1024 })
  .then(({ stdout }) => new Set(stdout.split("\0").filter(Boolean)));

/**
 * 工作区清掉以后，合并进来的那一版里有没有它、合并之后又变过没有。
 *
 * 那一版里没有的，再看仓库现在的提交里有没有：验收分几次才做完的（头一次没东西可合、补了提交再点一次），
 * 台账上记的还是头一次那个提交。这种说不出后来变没变，就不说。
 *
 * 合进的那个分支没在这个目录里检出（合进了别的长期分支）：内容不一样的那几个是另一版，不是它「后来改过」。
 */
async function mergedCopies({ path: root, branch }: WorkspaceRoot, task: typeof tasks.$inferSelect, paths: string[]) {
  const version = task.acceptedMergeCommit ?? task.acceptedPendingTree ?? "HEAD";
  const spec = ["--", ...paths.map((path) => `:(literal)${path}`)];
  const none = () => new Set<string>();
  if (!paths.length) return { present: none(), changed: none() };
  const filesIn = (tree: string) => git(root, ["ls-tree", "--name-only", "-z", tree, "--", ...paths]).catch(none);
  const elsewhere = !!task.acceptedMergeCommit && !!task.acceptedTargetBranch && !(branch && taskTargetsBranch(task, branch))
    && !await exec("git", ["-C", root, "merge-base", "--is-ancestor", version, "HEAD"]).then(() => true, () => false);
  const [merged, current, differs] = await Promise.all([
    filesIn(version),
    filesIn("HEAD"),
    git(root, ["diff", "--name-only", "--relative", "-z", version, ...spec]).catch(none),
  ]);
  if (elsewhere) return { present: new Set([...merged].filter((path) => !differs.has(path))), changed: none() };
  return { present: new Set([...merged, ...current]), changed: new Set([...merged].filter((path) => differs.has(path))) };
}

async function changedSince({ abs, listed, said }: Candidate, info: { size: number; mtime: Date }): Promise<boolean> {
  if (!listed) return !!said?.at && info.mtime.getTime() > Date.parse(said.at) + SETTLE_MS;
  if (info.size !== listed.size) return true;
  if (info.mtime.toISOString() === listed.mtime) return false;
  // 太大没记指纹的，大小没变就不说它变了：光是修改时间不同，多半是被拷贝过一次。
  return !!listed.digest && await fileDigest(abs) !== listed.digest;
}

/** 某一刻落在哪一回合里（那一回合什么时候开始的）。老记录的正文上没写，靠它补。 */
async function turnFinder(taskId: string) {
  const turns = (await db.select({ at: sessionTurns.startedAt }).from(sessionTurns).where(eq(sessionTurns.taskId, taskId))).map((row) => row.at).sort();
  return (at: string | null) => (at && turns.findLast((start) => start <= at)) || null;
}

type Given = { abs: string; mentioned: boolean; turn: string | null; at: string | null };

/**
 * 模型直接生成的图里，算交出来的那些：那一回合没有另外交文件，只把图摊在会话里。`given` 只收面板上会列出来
 * 的——顺口提到的、用户的附件、写了却找不到的，都不影响图。
 */
async function handedImages(taskId: string, given: readonly Given[]): Promise<GeneratedImage[]> {
  const images = await generatedImages(taskId);
  if (!images.length) return [];
  const real = await Promise.all(given.map(async ({ abs, mentioned }) => !mentioned || !!await stat(abs).catch(() => null)));
  const gave = given.filter((_, index) => real[index]);
  // 认不出是哪一回合给的（老记录），就算它后来给过。
  return images.filter(({ turn }) => !gave.some((said) => (said.turn ? said.turn === turn : !said.at || said.at >= turn)));
}

const storedCopy = async (image?: GeneratedImage) =>
  (image?.copy && await stat(join(UPLOADS_DIR, image.copy)).catch(() => null) ? image.copy : null);

type Dated = { at: string; item: TaskArtifact };

/** 按交出来的先后，新的在前。 */
export async function readTaskArtifacts(taskId: string, root: WorkspaceRoot): Promise<TaskArtifact[]> {
  const task = (await db.select().from(tasks).where(eq(tasks.id, taskId))).at(0);
  if (!task) return [];
  const { main, homes, locate } = await deliverableFinder(task, root);
  const found = new Map<string, Candidate>();
  let unread: unknown;
  for (const home of homes) {
    const writer = home.task.id;
    const listed = parseDeliverables(home.task.deliverables);
    const turnAt = await turnFinder(writer);
    const given: Given[] = [];
    const listedAt = listed.map((item) => item.at).sort().at(-1);
    const settled = (began: string | null | undefined) => !!listedAt && (!began || began <= listedAt);
    for (const item of listed) {
      const where = await locate(writer, item.path);
      if (!where) continue;
      given.push({ abs: where.abs, mentioned: false, turn: turnAt(item.at), at: item.at });
      const known = found.get(where.abs);
      if (!(known?.listed && known.listed.at > item.at)) found.set(where.abs, { ...known, ...where, kind: kindOf(item.path) ?? "file", listed: item });
    }
    for (const said of await replyFiles(writer, (reason) => { unread ??= reason; })) {
      if (said.aside) continue;
      const where = await locate(writer, said.path);
      if (!where) continue;
      const turn = said.turn ?? turnAt(said.at);
      given.push({ ...said, turn, abs: where.abs });
      const known = found.get(where.abs);
      if (settled(turn ?? said.at) && !known) continue;
      // 给过链接的，后面再用行内代码写到也还是给过的。
      const mentioned = said.mentioned && (known?.said?.mentioned ?? true);
      found.set(where.abs, { ...where, kind: said.kind, ...known, said: { ...said, mentioned, taskId: writer } });
    }
    for (const image of await handedImages(writer, given)) {
      if (settled(image.turn)) continue;
      // 没有原件的，文件就是 uploads 里那一份。
      const abs = join(UPLOADS_DIR, image.copy ?? "");
      const where = (image.original && await locate(writer, image.original)) || (image.copy && { path: abs, abs, outside: true, own: false, home });
      if (where) found.set(where.abs, { ...where, kind: "image", ...found.get(where.abs), drawn: image });
    }
  }
  // 有话读不了、别处也没找到，就不能说它没交。
  if (!found.size && unread) throw unread;

  // 有自己工作区的任务，工作区已经不在了：相对路径指的是合并后的那一份，仓库里碰巧同名的不算。
  const merged = new Map(await Promise.all(homes.filter((home) => home.cleaned).map(async (home) => [home, await mergedCopies(
    home.root, home.task, [...found.values()].filter((item) => item.own && item.home === home).map((item) => item.path),
  )] as const)));
  // 只摊在会话里、没再提过的图没有像样的文件名。
  const unnamed = [...found.values()].filter((item) => !item.listed && !item.said);
  const placed = await Promise.all([...found.values()].map(async (item): Promise<Dated | null> => {
    const { path, abs, kind, listed, said, drawn, outside, own, home } = item;
    const nth = unnamed.length > 1 ? ` ${unnamed.indexOf(item) + 1}` : "";
    const inMerge = own ? merged.get(home) : undefined;
    const info = inMerge && !inMerge.present.has(path) ? null : await stat(abs).catch(() => null);
    const base: Pick<TaskArtifact, "path" | "name" | "dir" | "kind" | "note" | "copy" | "owner"> = {
      path, kind,
      ...(unnamed.includes(item) ? { name: `生成的图片${nth}${extname(path)}`, dir: "" } : { name: basename(path), dir: path.split(/[/\\]/).slice(0, -1).join("/") }),
      ...(listed?.note ? { note: listed.note } : {}),
      ...(!outside && home.base !== main.base ? { owner: { taskId: home.task.id, title: home.task.title } } : {}),
    };
    const here = info?.isFile() ? info : null;
    if (!here && !listed && !drawn && said?.mentioned) return null; // 只是写到、又找不到的，多半本来就不是文件
    const at = said?.at ?? (said ? "9" : (listed ?? drawn)!.at);
    const saved = kind === "image" && (!here || outside)
      ? (said && await savedCopy(said.taskId, said.sessionId, said.path)) ?? await storedCopy(drawn) : null;
    if (saved) base.copy = saved;
    if (!here) return { at, item: { ...base, size: null, mtime: null, state: "missing" } };
    const changed = inMerge ? inMerge.changed.has(path) : await changedSince(item, here);
    return { at, item: {
      ...base,
      size: here.size,
      mtime: here.mtime.toISOString(),
      ...(changed ? { state: "changed" as const } : {}),
      ...(outside ? { outside: { openable: !!await resolveOpenableLocalPath(abs) } } : {}),
    } };
  }));
  return placed.filter((entry) => entry !== null).sort((a, b) => b.at.localeCompare(a.at)).map((entry) => entry.item);
}
