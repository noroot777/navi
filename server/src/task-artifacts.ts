import { stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { eq } from "drizzle-orm";
import { kindOf, type ArtifactKind } from "./artifact-kind.js";
import { db } from "./db/index.js";
import { sessionTurns, tasks } from "./db/schema.js";
import { deliverableFinder, type Home, type Place } from "./deliverable-paths.js";
import { execFileText as exec } from "./exec.js";
import type { WorkspaceRoot } from "./file-browser.js";
import { fileDigest } from "./file-digest.js";
import { resolveOpenableLocalPath } from "./local-open-routes.js";
import { UPLOADS_DIR } from "./paths.js";
import { generatedImages, replyFiles, savedCopy, type ReplyFile } from "./reply-files.js";
import { parseDeliverables, type Deliverable } from "./task-deliverables.js";

// 「这个任务交出来的成品」。来源只有两个，都是任务自己说的：交付时列的清单（task-deliverables.ts），
// 和给用户的回复里给出的文件、图片（reply-files.ts）。**不从磁盘上的痕迹去推是谁做的**：命令写出来的
// 文件没有可靠的归属证据，而忘了说的那一个不出现，是用户接受的代价（2026-12-29）。
//
// 用行内代码写的路径，是没交清单的任务才拿来补的：交了清单，正文里再写到的多半是在讲源码。模型直接
// 生成的图也算回复的一部分，但只在那一回合没提别的文件时：提了，这些图就是做它的素材。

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

type Candidate = Place & { kind: ArtifactKind; listed?: Deliverable; said?: ReplyFile & { taskId: string } };

/** 说完那句话之后，收尾、落盘还会晚一点点。 */
const SETTLE_MS = 5000;

const git = (root: string, args: string[]) => exec("git", ["--no-optional-locks", "-C", root, ...args], { maxBuffer: 32 * 1024 * 1024 })
  .then(({ stdout }) => new Set(stdout.split("\0").filter(Boolean)));

/**
 * 工作区清掉以后，合并进来的那一版里有没有它、合并之后又变过没有。
 *
 * 那一版里没有的，再看仓库现在的提交里有没有：验收分几次才做完的（头一次没东西可合、补了提交再点一次），
 * 台账上记的还是头一次那个提交。这种说不出后来变没变，就不说。
 */
async function mergedCopies(root: string, task: typeof tasks.$inferSelect, paths: string[]) {
  const version = task.acceptedMergeCommit ?? task.acceptedPendingTree ?? "HEAD";
  const spec = ["--", ...paths.map((path) => `:(literal)${path}`)];
  const none = () => new Set<string>();
  if (!paths.length) return { present: none(), changed: none() };
  const filesIn = (tree: string) => git(root, ["ls-tree", "--name-only", "-z", tree, "--", ...paths]).catch(none);
  const [merged, current, differs] = await Promise.all([
    filesIn(version),
    filesIn("HEAD"),
    git(root, ["diff", "--name-only", "--relative", "-z", version, ...spec]).catch(none),
  ]);
  return { present: new Set([...merged, ...current]), changed: new Set([...merged].filter((path) => differs.has(path))) };
}

async function changedSince({ abs, listed, said }: Candidate, info: { size: number; mtime: Date }): Promise<boolean> {
  if (!listed) return !!said?.at && info.mtime.getTime() > Date.parse(said.at) + SETTLE_MS;
  if (info.size !== listed.size) return true;
  if (info.mtime.toISOString() === listed.mtime) return false;
  // 太大没记指纹的，大小没变就不说它变了：光是修改时间不同，多半是被拷贝过一次。
  return !!listed.digest && await fileDigest(abs) !== listed.digest;
}

/** 一个文件都没提、只把生成的图摊在会话里的那几回合：图本身就是交出来的东西。 */
async function drawnOnly({ task }: Home, replied: readonly ReplyFile[], listed: readonly Deliverable[], taken: Set<string>): Promise<Dated[]> {
  const images = await generatedImages(task.id);
  if (!images.length) return [];
  const turns = (await db.select({ at: sessionTurns.startedAt }).from(sessionTurns).where(eq(sessionTurns.taskId, task.id))).map((row) => row.at).sort();
  const turnAt = (at: string) => turns.findLast((start) => start <= at);
  const gave = [...replied.map(({ turn, at }) => ({ turn: turn ?? (at && turnAt(at)), at })), ...listed.map(({ at }) => ({ turn: turnAt(at), at }))];
  // 认不出是哪一回合给的（老记录），就算它后来给过。
  const drawn = images.filter(({ turn, original }) => !taken.has(original ?? "")
    && !gave.some((said) => (said.turn ? said.turn === turn : !said.at || said.at >= turn)));
  return Promise.all(drawn.map(async ({ copy, original, at }, index): Promise<Dated> => {
    const stored = copy && join(UPLOADS_DIR, copy);
    const path = original ?? stored!;
    const [info, saved] = await Promise.all([stat(path).catch(() => null), stored ? stat(stored).catch(() => null) : null]);
    const here = info ?? saved;
    return { at, item: {
      path, name: `生成的图片${drawn.length > 1 ? ` ${index + 1}` : ""}${extname(path)}`, dir: "", kind: "image",
      size: here?.size ?? null, mtime: here?.mtime.toISOString() ?? null,
      ...(here ? {} : { state: "missing" as const }),
      ...(info ? { outside: { openable: !!await resolveOpenableLocalPath(path) } } : {}),
      ...(saved ? { copy } : {}),
    } };
  }));
}

type Dated = { at: string; item: TaskArtifact };

/** 按交出来的先后，新的在前。 */
export async function readTaskArtifacts(taskId: string, root: WorkspaceRoot): Promise<TaskArtifact[]> {
  const task = (await db.select().from(tasks).where(eq(tasks.id, taskId))).at(0);
  if (!task) return [];
  const { main, homes, locate } = await deliverableFinder(task, root);
  const found = new Map<string, Candidate>();
  const drawn: Dated[] = [];
  for (const home of homes) {
    const writer = home.task.id;
    const listed = parseDeliverables(home.task.deliverables);
    for (const item of listed) {
      const where = await locate(writer, item.path);
      const known = where && found.get(where.abs);
      if (where && !(known?.listed && known.listed.at > item.at)) found.set(where.abs, { ...known, ...where, kind: kindOf(item.path) ?? "file", listed: item });
    }
    const replied = await replyFiles(writer);
    for (const said of replied) {
      if (said.aside) continue;
      const where = await locate(writer, said.path);
      if (!where) continue;
      const known = found.get(where.abs);
      if (said.mentioned && listed.length && !known) continue;
      // 给过链接的，后面再用行内代码写到也还是给过的。
      const mentioned = said.mentioned && (known?.said?.mentioned ?? true);
      found.set(where.abs, { ...where, kind: said.kind, ...known, said: { ...said, mentioned, taskId: writer } });
    }
    drawn.push(...await drawnOnly(home, replied, listed, new Set(found.keys())));
  }

  // 有自己工作区的任务，工作区已经不在了：相对路径指的是合并后的那一份，仓库里碰巧同名的不算。
  const merged = new Map(await Promise.all(homes.filter((home) => home.cleaned).map(async (home) => [home, await mergedCopies(
    home.root.path, home.task, [...found.values()].filter((item) => item.own && item.home === home).map((item) => item.path),
  )] as const)));
  const placed = await Promise.all([...found.values()].map(async (item): Promise<Dated | null> => {
    const { path, abs, kind, listed, said, outside, own, home } = item;
    const inMerge = own ? merged.get(home) : undefined;
    const info = inMerge && !inMerge.present.has(path) ? null : await stat(abs).catch(() => null);
    const base: Pick<TaskArtifact, "path" | "name" | "dir" | "kind" | "note" | "copy" | "owner"> = {
      path, name: basename(path), dir: path.split(/[/\\]/).slice(0, -1).join("/"), kind,
      ...(listed?.note ? { note: listed.note } : {}),
      ...(!outside && home.base !== main.base ? { owner: { taskId: home.task.id, title: home.task.title } } : {}),
    };
    const here = info?.isFile() ? info : null;
    if (!here && !listed && said?.mentioned) return null; // 只是写到、又找不到的，多半本来就不是文件
    const at = said?.at ?? (said ? "9" : listed!.at);
    const saved = kind === "image" && said && (!here || outside) ? await savedCopy(said.taskId, said.sessionId, said.path) : null;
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
  return [...placed.filter((entry) => entry !== null), ...drawn].sort((a, b) => b.at.localeCompare(a.at)).map((entry) => entry.item);
}
