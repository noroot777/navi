import { stat } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { eq } from "drizzle-orm";
import { deliveredPath } from "@navi/shared/delivered-path";
import type { ArtifactKind } from "./artifact-kind.js";
import { bus } from "./bus.js";
import { db } from "./db/index.js";
import { sessions, sessionTurns, tasks } from "./db/schema.js";
import { deliverableSite, versionRoot, type Spot } from "./deliverable-store.js";
import { fileDigest } from "./file-digest.js";
import { UPLOADS_DIR } from "./paths.js";
import { generatedImages, replyFiles, savedCopy, type ReplyFile } from "./reply-files.js";
import { parseDeliverables, saveDeliverables, withDeliverables, type Deliverable } from "./task-deliverables.js";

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
//
// 文件交出来那一刻就定下是哪一份、在哪儿（deliverable-store.ts），这里只照记录列。

export interface TaskArtifact {
  /** 它的地址（shared 的 delivered-path.ts），读、下载、预览都拿它去问文件接口。 */
  path: string;
  name: string;
  /** 在哪个目录：工作目录里的是相对路径，外面的是绝对路径。 */
  dir: string;
  kind: ArtifactKind;
  size: number | null;
  mtime: string | null;
  /** 交付时写的那一句说明。 */
  note?: string;
  /** 交出来之后原件又改过 / 现在找不到了。 */
  state?: "changed" | "missing";
  /** 交的时候另存了一份，打开的是那一份，不是原件。 */
  kept?: true;
  /** 引用到的文件没能都存下来，打开可能是残的。 */
  partial?: true;
  /** 团队里是哪个成员交的。 */
  by?: string;
}

/** 说完话到文件落盘、说完那一刻记下来，前后差的这一点不算后来改的。 */
const SETTLE_MS = 5000;

type Want = { spot: Spot; at: string; said: ReplyFile };

/** 把回复里给出的文件收进记录：新给的定下那一版，已经收过的不动。返回这个任务现在的全部成品。 */
const collectReplies = (taskId: string, onUnread: (reason: unknown) => void) => withDeliverables(taskId, async (): Promise<Deliverable[]> => {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
  if (!task) return [];
  const before = parseDeliverables(task.deliverables);
  const known = new Map(before.items.map((item) => [item.ref, item]));
  const next = new Map(before.items.filter((item) => item.listed).map((item) => [item.ref, item]));
  const settled = (began: string) => !!before.at && began <= before.at;
  const site = await deliverableSite(task);
  const runs = new Map((await db.select().from(sessions).where(eq(sessions.taskId, taskId))).map((run) => [run.id, run]));
  const turns = (await db.select().from(sessionTurns).where(eq(sessionTurns.taskId, taskId))).sort((a, b) => a.startedAt.localeCompare(b.startedAt));

  let unread = false;
  const missed = (reason: unknown) => { unread = true; onUnread(reason); };
  const wants = new Map<string, Want>();
  const given: { ref: string; turn: string | null; at: string; mentioned: boolean }[] = [];
  for (const said of await replyFiles(taskId, missed)) {
    if (said.aside) continue;
    const run = runs.get(said.sessionId);
    const turn = turns.findLast((row) => row.sessionId === said.sessionId && (said.turn ? row.startedAt === said.turn : !!said.at && row.startedAt <= said.at));
    // 还没说完的先不收：文件可能还在写。老记录没写哪一回合，按会话的时刻算。
    const at = said.at ?? turn?.endedAt ?? run?.endedAt ?? (said.turn ? null : run?.startedAt);
    const began = said.turn ?? turn?.startedAt ?? null;
    if (!at || settled(began ?? at)) continue;
    const cwd = turn?.cwd ?? run?.cwd ?? site.repo;
    const spot = cwd && await site.spotOf(said.path, cwd);
    if (!spot) continue;
    given.push({ ref: spot.ref, turn: began, at, mentioned: said.mentioned });
    const last = wants.get(spot.ref);
    // 给过链接的，后面再用行内代码写到也还是给过的。
    const mentioned = said.mentioned && (last?.said.mentioned ?? true);
    wants.set(spot.ref, { ...(last && last.at > at ? last : { spot, at }), said: { ...(last && last.at > at ? last.said : said), mentioned } });
  }

  const settle = async (spot: Spot, at: string, facts: Partial<Deliverable> & { kind: ArtifactKind }, copy: () => Promise<string | null>) => {
    const old = known.get(spot.ref);
    if (old && old.at >= at) return void next.set(spot.ref, old);
    try {
      // 有过一版、文件后来没了的，留着那一版；头一次收就不在的，才去找它那时候的样子。
      const version = await site.keep(spot, old?.version ? undefined : copy) ?? old?.version;
      next.set(spot.ref, { ...(old?.listed ? old : {}), ref: spot.ref, abs: spot.abs, at, ...facts, ...(version ? { version } : {}) });
    } catch (error) {
      // 没存成（磁盘满了、没权限）：先不记，下一次再收。
      console.warn(`[navi] 任务 ${taskId} 的成品没能存下来：${spot.abs}`, error);
      if (old) next.set(spot.ref, old);
    }
  };
  for (const { spot, at, said } of wants.values()) {
    await settle(spot, at, { kind: said.kind, ...(said.mentioned ? { mentioned: true as const } : {}) }, async () => {
      const copy = said.kind === "image" && await savedCopy(taskId, said.sessionId, said.path);
      return copy ? onDisk(join(UPLOADS_DIR, copy)) : null;
    });
  }
  // 模型直接画在会话里的图：那一回合没有另外交文件才算。只是写到、又找不到的不算交了。
  const gave = given.filter(({ ref, mentioned }) => !mentioned || next.get(ref)?.version);
  for (const { original, copy, turn, at } of await generatedImages(taskId, missed)) {
    if (settled(turn) || gave.some((said) => (said.turn ? said.turn === turn : said.at >= turn))) continue;
    const saved = copy ? join(UPLOADS_DIR, copy) : null;
    const spot = (original && await site.spotOf(original)) || (saved && { ref: `drawn:${copy}`, abs: saved, root: UPLOADS_DIR, rel: copy!, inPlace: false });
    if (!spot || next.has(spot.ref)) continue;
    await settle(spot, at, { kind: "image", drawn: true }, async () => saved && onDisk(saved));
  }
  // 有话读不了，就分不清是撤掉了还是没读到，以前收的都留着。
  if (unread) for (const item of before.items) if (!next.has(item.ref)) next.set(item.ref, item);

  const after = { ...before, items: [...next.values()] };
  if (JSON.stringify(after) !== JSON.stringify(before)) await saveDeliverables(taskId, before, after);
  return after.items;
});

const onDisk = async (path: string) => (await stat(path).then((info) => info.isFile(), () => false) ? path : null);

/**
 * 每一回合说完就收：晚了文件可能又改过，工作区也可能已经清掉。面板来读时还会再收一次，这里漏掉的（重启、老任务）
 * 由它补上。
 */
let watching = false;
export function watchReplyFiles(): void {
  if (watching) return;
  watching = true;
  // 正文的收尾有的写在回合结束的事件之后，任务落定时再收一次才读得到。
  const due = new Set<string>();
  const collect = (taskId: string) => void collectReplies(taskId, () => {}).catch((error) => {
    console.warn(`[navi] 收任务 ${taskId} 回复里的成品失败，打开面板时再收:`, error);
  });
  bus.subscribe((event) => {
    if (event.type === "agent.event" && (event.event.kind === "turnEnd" || event.event.kind === "done")) {
      due.add(event.taskId);
      collect(event.taskId);
    } else if (event.type === "task.updated" && event.task.status !== "running" && due.delete(event.task.id)) {
      collect(event.task.id);
    }
  });
}

async function changedSince({ abs, at, version }: Deliverable): Promise<boolean> {
  if (version!.mtime && Date.parse(version!.mtime) > Date.parse(at) + SETTLE_MS) return true;
  const info = await stat(abs).catch(() => null);
  if (!info?.isFile()) return false;
  if (info.size !== version!.size) return true;
  // 太大没记指纹的，大小没变就不说它变了：光是修改时间不同，多半是被拷贝过一次。
  return info.mtime.toISOString() !== version!.mtime && !!version!.digest && await fileDigest(abs) !== version!.digest;
}

/** 按交出来的先后，新的在前。 */
export async function readTaskArtifacts(taskId: string): Promise<TaskArtifact[]> {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
  if (!task) return [];
  const crew = task.mode === "team" ? await db.select().from(tasks).where(eq(tasks.parentId, taskId)) : [];
  let unread: unknown;
  const all = (await Promise.all([task, ...crew].map(async (writer) => (
    await collectReplies(writer.id, (reason) => { unread ??= reason; })).map((item) => ({ item, writer }))))).flat()
    .filter(({ item }) => item.version || !item.mentioned) // 只是写到、又找不到的，多半本来就不是文件
    .sort((a, b) => b.item.at.localeCompare(a.item.at));
  // 两个人交的是同一个文件，只列最近那一次。成员的活合进调度台之后，那边再提一次也还是它：连引用到的文件都一样才算。
  const seen: typeof all = [];
  const items = all.filter((one) => {
    const { ref, version } = one.item;
    const twin = seen.some(({ item, writer }) => item.ref === ref || (writer !== one.writer && !!version?.print && item.version?.print === version.print));
    if (!twin) seen.push(one);
    return !twin;
  });
  const drawn = items.filter(({ item }) => item.drawn);
  const shown = await Promise.all(items.map(async ({ item, writer }): Promise<TaskArtifact> => {
    const { ref, abs, kind, note, version } = item;
    const nth = drawn.findIndex((one) => one.item === item);
    const rest = version?.path ?? (/^[\w-]{2,}:/.test(ref) ? ref.slice(ref.indexOf(":") + 1) : basename(abs));
    const here = version && await onDisk(join(versionRoot(writer.id, version), version.path));
    const state = !here ? "missing" as const : await changedSince(item) ? "changed" as const : null;
    return {
      path: deliveredPath(writer.id, version?.key ?? "none", version ? rest : abs.replace(/^[/\\]+/, "")),
      name: nth < 0 ? basename(rest) : `生成的图片${drawn.length > 1 ? ` ${drawn.length - nth}` : ""}${extname(rest)}`,
      dir: nth >= 0 ? "" : ref === abs ? dirname(abs) : rest.split("/").slice(0, -1).join("/"),
      kind, size: here ? version!.size : null, mtime: here ? version!.mtime ?? item.at : null,
      ...(note ? { note } : {}), ...(state ? { state } : {}), ...(version && !version.inPlace ? { kept: true as const } : {}), ...(here && version!.partial ? { partial: true as const } : {}), ...(writer === task ? {} : { by: writer.title }),
    };
  }));
  // 有话读不了、别处也没找到，就不能说它没交。
  if (!shown.length && unread) throw unread;
  return shown;
}
