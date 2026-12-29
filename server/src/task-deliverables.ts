import { join } from "node:path";
import { and, desc, eq, isNotNull, ne, type SQL } from "drizzle-orm";
import { splitDelivered } from "@navi/shared/delivered-path";
import { kindOf, type ArtifactKind } from "./artifact-kind.js";
import { db } from "./db/index.js";
import { sessions, sessionTurns, tasks } from "./db/schema.js";
import { deliverableSite, dropVersion, versionRoot, type Staged, type Version } from "./deliverable-store.js";
import type { WorkspaceRoot } from "./file-browser.js";
import { serialize } from "./monitors.js";

// 任务交出来的成品，记在任务行上：交付时列的清单（complete_task 的 `deliverables`，这个文件管写），和回复里
// 给出的（task-artifacts.ts 管写，也管读出来给面板）。文件本身在哪见 deliverable-store.ts。
//
// 清单只是「给用户看哪些」，不是完成的条件：路径写错了照样算完成，只在返回里说一句哪几个没找到。

export type Deliverable = {
  /** 是哪个文件（deliverable-store.ts 的 Spot）；`abs` 是原件在哪，回头看它后来改过没有。 */
  ref: string;
  abs: string;
  kind: ArtifactKind;
  /** 最近一次给它是什么时候，`version` 就是那时候的样子；那时候没找到文件的没有 `version`。 */
  at: string;
  version?: Version;
  /** 在清单上，和清单里写的那句说明。 */
  listed?: true;
  note?: string;
  /** 只是用行内代码写到，没给链接也没贴图。 */
  mentioned?: true;
  /** 模型直接画在会话里的图，没有像样的文件名。 */
  drawn?: true;
};

/** `at` = 最近一次交清单是什么时候，没交过就没有。一个文件都没列上，也是「交过了」。 */
export type DeliverableList = { at?: string; items: Deliverable[] };

const MAX_NOTE = 200;

export function parseDeliverables(raw: string | null | undefined): DeliverableList {
  try {
    const list = JSON.parse(raw || "null") as Partial<DeliverableList> | null;
    return {
      ...(typeof list?.at === "string" ? { at: list.at } : {}),
      items: Array.isArray(list?.items) ? list.items.filter((item) => typeof item?.ref === "string" && typeof item.at === "string") : [],
    };
  } catch {
    return { items: [] };
  }
}

/** 同一个任务的记录一次只改一处：交清单和收回复会撞在同一刻。 */
export const withDeliverables = <T>(taskId: string, job: () => Promise<T>) => serialize(`deliverables:${taskId}`, job);

/** 写记录，写成了才把存好的文件摆上去；不再有的那几份删掉。返回写成没有。 */
export async function saveDeliverables(taskId: string, before: DeliverableList, after: DeliverableList, staged: Staged[], where: (SQL | undefined)[] = []): Promise<boolean> {
  const saved = await db.update(tasks).set({ deliverables: JSON.stringify(after) }).where(and(eq(tasks.id, taskId), ...where)).returning({ id: tasks.id });
  await Promise.all(staged.map((one) => (saved.length ? one.commit() : one.discard())));
  if (!saved.length) return false;
  const kept = new Set(after.items.map((item) => item.version?.key));
  for (const { version } of before.items) if (version && !kept.has(version.key)) await dropVersion(taskId, version);
  return true;
}

/** 智能体交上来的那一份；形状不对的条目不要，这一次没带清单是 null。 */
function requested(input: unknown): { path: string; note: string }[] | null {
  if (!Array.isArray(input)) return null;
  return input.flatMap((item: { path?: unknown; note?: unknown } | null) => {
    if (typeof item?.path !== "string" || !item.path.trim()) return [];
    const note = typeof item.note === "string" ? item.note.replace(/\s+/g, " ").trim().slice(0, MAX_NOTE) : "";
    return [{ path: item.path.trim().replace(/^file:\/\/(?:\/(?=[A-Za-z]:\/))?/i, ""), note }];
  });
}

/** 正在干活的那一回合的工作目录，清单里的相对路径按它算。 */
async function workingDir(taskId: string): Promise<string | null> {
  const [turn] = await db.select({ cwd: sessionTurns.cwd }).from(sessionTurns).innerJoin(sessions, eq(sessions.id, sessionTurns.sessionId))
    .where(and(eq(sessionTurns.taskId, taskId), isNotNull(sessionTurns.cwd), ne(sessions.role, "reviewer"))).orderBy(desc(sessionTurns.startedAt)).limit(1);
  if (turn) return turn.cwd;
  const [session] = await db.select({ cwd: sessions.cwd }).from(sessions)
    .where(and(eq(sessions.taskId, taskId), isNotNull(sessions.cwd), ne(sessions.role, "reviewer"))).orderBy(desc(sessions.startedAt)).limit(1);
  return session?.cwd ?? null;
}

/**
 * 记下这一次交的清单，跟以前交的合在一起：同一个文件只留最近那一条。返回要告诉智能体的话，没有就是 null。
 * `where` = 这次调用还算不算数（回合、方向身份），跟完成确认用同一份。
 */
export function recordDeliverables(taskId: string, input: unknown, where: (SQL | undefined)[]): Promise<string | null> {
  const wanted = requested(input);
  if (!wanted) return Promise.resolve(null);
  return withDeliverables(taskId, async () => {
    const [task] = await db.select().from(tasks).where(and(eq(tasks.id, taskId), ...where));
    if (!task) return null;
    const site = await deliverableSite(task);
    const cwd = await workingDir(taskId) ?? site.repo;
    const before = parseDeliverables(task.deliverables);
    // 时钟往回拨过，也得比上一次晚。
    const at = new Date(Math.max(Date.now(), before.at ? Date.parse(before.at) + 1 : 0)).toISOString();
    const items = new Map(before.items.map((item) => [item.ref, item]));
    const staged = new Map<string, Staged>();
    const missing: string[] = [];
    const failed: string[] = [];
    for (const { path, note } of cwd ? wanted : []) {
      const spot = await site.spotOf(path, cwd!);
      if (!spot) continue;
      try {
        const kept = await site.keep(spot);
        if (!kept) { missing.push(path); continue; }
        await staged.get(spot.ref)?.discard();
        staged.set(spot.ref, kept);
        items.set(spot.ref, { ref: spot.ref, abs: spot.abs, kind: kindOf(path) ?? "file", at, version: kept.version, listed: true, ...(note ? { note } : {}) });
      } catch (error) {
        failed.push(`${path}（${error instanceof Error ? error.message : String(error)}）`);
      }
    }
    await saveDeliverables(taskId, before, { at, items: [...items.values()] }, [...staged.values()], where);
    return [
      missing.length ? `成品清单里这几个不是现有的文件，没有列上：${missing.join("、")}。改对路径再调一次就会补上。` : "",
      failed.length ? `成品清单里这几个没能存下来，没有列上：${failed.join("、")}。` : "",
    ].join("") || null;
  });
}

const gone = () => Object.assign(new Error("这份成品已经不在了"), { status: 404 });

/**
 * 成品的地址（shared 的 delivered-path.ts）指的是哪个目录里的哪个文件；普通路径是 null。`viewer` = 在哪个任务里看，
 * 只认它自己的和它团队成员的。认不出、不在了就抛 404，不退回工作目录去找同名的。
 */
export async function deliveredAt(viewer: string, path: string): Promise<{ root: WorkspaceRoot; rest: string; base: string } | null> {
  const address = splitDelivered(path);
  if (!address) return null;
  const [task] = await db.select().from(tasks).where(eq(tasks.id, address.taskId));
  if (!task || (task.id !== viewer && task.parentId !== viewer)) throw gone();
  const version = parseDeliverables(task.deliverables).items.find((item) => item.version?.key === address.key)?.version;
  if (!version) throw gone();
  const root: WorkspaceRoot = { path: versionRoot(task.id, version), branch: null, gitRepo: false, source: "delivered", repo: null, projectId: task.projectId };
  return { root, rest: address.rest, base: address.base };
}

/**
 * 接力到这台机器：存下的那几份跟着运行目录过来了；留在项目目录里没另存的，到这边的项目里找。别的位置是那台机器上的，
 * 不认（对方写什么就去读什么，等于把这台机器的文件交出去）。
 */
export function rehomeDeliverables(raw: string | null | undefined, repo: string): string | null {
  if (!raw) return null;
  const list = parseDeliverables(raw);
  return JSON.stringify({ ...list, items: list.items.map(({ version, ...item }) => {
    if (typeof version?.path !== "string" || !/^[0-9a-f]{12}$/.test(version.key)) return item;
    if (!version.inPlace) return { ...item, version };
    return item.ref.startsWith("repo:") ? { ...item, abs: join(repo, version.path), version: { ...version, inPlace: repo } } : item;
  }) });
}
