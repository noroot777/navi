import { stat } from "node:fs/promises";
import { and, eq, type SQL } from "drizzle-orm";
import { db } from "./db/index.js";
import { tasks } from "./db/schema.js";
import { deliverableFinder } from "./deliverable-paths.js";
import { fileDigest } from "./file-digest.js";
import { taskFileRoot } from "./file-browser.js";
import { serialize } from "./monitors.js";

// 任务交付时列出来的成品清单（complete_task 的 `deliverables`），存在任务行上。读的那一头是
// task-artifacts.ts。
//
// 清单只是「给用户看哪些」，不是完成的条件：路径写错了照样算完成，只在返回里说一句哪几个没找到。

export type Deliverable = {
  /** 见 deliverable-paths.ts：交它的那个任务工作目录里的相对路径，或外面的绝对路径。 */
  path: string;
  note: string;
  /** 交上来那一刻的样子，回头拿它看「后来改过没有」。 */
  size: number;
  mtime: string;
  digest: string | null;
  at: string;
};

/** 交过清单这件事本身也要记：一个文件都没列上，也是「交过了」，不能退回去猜回复。 */
export type DeliverableList = {
  /** 最近一次交是什么时候。 */
  at: string;
  items: Deliverable[];
};

const MAX_NOTE = 200;

/** 每次交都比上一次晚：同一毫秒里交两次、重启前后时钟往回拨过，也得说得清哪次在后。 */
let last = 0;
const stampAfter = (before: string | undefined) => {
  last = Math.max(Date.now(), last + 1);
  return new Date(Math.max(last, before ? Date.parse(before) + 1 : 0)).toISOString();
};

/** 没交过是 null。 */
export function parseDeliverables(raw: string | null | undefined): DeliverableList | null {
  if (!raw) return null;
  try {
    const list = JSON.parse(raw) as { at?: unknown; items?: unknown } | null;
    if (typeof list?.at !== "string" || !Number.isFinite(Date.parse(list.at)) || !Array.isArray(list.items)) return null;
    return { at: list.at, items: list.items.filter((row): row is Deliverable => typeof row?.path === "string" && typeof row.at === "string") };
  } catch {
    return null;
  }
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

/**
 * 记下这一次交的清单，跟以前交的合在一起：同一个文件只留最近那一条。返回要告诉智能体的话，没有就是 null。
 * `where` = 这次调用还算不算数（回合、方向身份），跟完成确认用同一份。
 */
export async function recordDeliverables(taskId: string, input: unknown, where: (SQL | undefined)[]): Promise<string | null> {
  const items = requested(input);
  if (!items) return null;
  const task = (await db.select().from(tasks).where(eq(tasks.id, taskId))).at(0);
  const root = task && await taskFileRoot(taskId);
  if (!root) return null;
  const { locate, main } = await deliverableFinder(task, root);
  const at = stampAfter(parseDeliverables(task.deliverables)?.at);
  const missing: string[] = [];
  const fresh: Deliverable[] = [];
  for (const { path, note } of items) {
    const spot = await locate(taskId, path);
    if (!spot) continue;
    const info = await stat(spot.abs).catch(() => null);
    if (!info?.isFile()) missing.push(path);
    else fresh.push({ path: spot.home === main ? spot.path : spot.abs, note, size: info.size, mtime: info.mtime.toISOString(), digest: await fileDigest(spot.abs), at });
  }
  await serialize(`task:${taskId}`, async () => {
    const row = (await db.select({ deliverables: tasks.deliverables }).from(tasks).where(eq(tasks.id, taskId))).at(0);
    const before = parseDeliverables(row?.deliverables);
    const kept = new Map(before?.items.map((item) => [item.path, item]));
    // 两次几乎同时交的，看文件花的时间不一样，后交的可能先写进来。
    for (const item of fresh) if (!(kept.get(item.path)?.at! > item.at)) kept.set(item.path, item);
    const list: DeliverableList = { at: before && before.at > at ? before.at : at, items: [...kept.values()] };
    await db.update(tasks).set({ deliverables: JSON.stringify(list) }).where(and(eq(tasks.id, taskId), ...where));
  });
  return missing.length ? `成品清单里这几个不是现有的文件，没有列上：${missing.join("、")}。改对路径再调一次就会补上。` : null;
}
