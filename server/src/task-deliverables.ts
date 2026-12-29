import { stat } from "node:fs/promises";
import { and, eq, type SQL } from "drizzle-orm";
import { db } from "./db/index.js";
import { tasks } from "./db/schema.js";
import { crewOf, deliverablePlacer } from "./deliverable-paths.js";
import { fileDigest } from "./file-digest.js";
import { taskFileRoot } from "./file-browser.js";
import { serialize } from "./monitors.js";
import { now } from "./util.js";

// 任务交付时列出来的成品清单（complete_task 的 `deliverables`），存在任务行上。读的那一头是
// task-artifacts.ts。
//
// 清单只是「给用户看哪些」，不是完成的条件：路径写错了照样算完成，只在返回里说一句哪几个没找到。

export type Deliverable = {
  /** 见 deliverable-paths.ts：工作目录里的相对路径，或外面的绝对路径。 */
  path: string;
  note: string;
  /** 交上来那一刻的样子，回头拿它看「后来改过没有」。 */
  size: number;
  mtime: string;
  digest: string | null;
  at: string;
};

const MAX_PER_CALL = 60;
const MAX_KEPT = 300;
const MAX_NOTE = 200;

export function parseDeliverables(raw: string | null | undefined): Deliverable[] {
  if (!raw) return [];
  try {
    const rows: unknown = JSON.parse(raw);
    return Array.isArray(rows) ? rows.filter((row): row is Deliverable => typeof row?.path === "string" && typeof row.at === "string") : [];
  } catch {
    return [];
  }
}

/** 智能体交上来的那一份；形状不对的条目不要。 */
function requested(input: unknown): { path: string; note: string }[] {
  if (!Array.isArray(input)) return [];
  return input.slice(0, MAX_PER_CALL).flatMap((item: { path?: unknown; note?: unknown } | null) => {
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
  if (!items.length) return null;
  const task = (await db.select().from(tasks).where(eq(tasks.id, taskId))).at(0);
  const root = task && await taskFileRoot(taskId);
  if (!root) return null;
  const place = await deliverablePlacer(task, root, (await crewOf(task)).map((row) => row.id));
  const at = now();
  const missing: string[] = [];
  const fresh: Deliverable[] = [];
  for (const { path, note } of items) {
    const spot = await place(path);
    if (!spot) continue;
    const info = await stat(spot.abs).catch(() => null);
    if (!info?.isFile()) missing.push(path);
    else fresh.push({ path: spot.path, note, size: info.size, mtime: info.mtime.toISOString(), digest: await fileDigest(spot.abs), at });
  }
  if (fresh.length) {
    await serialize(`task:${taskId}`, async () => {
      const row = (await db.select({ deliverables: tasks.deliverables }).from(tasks).where(eq(tasks.id, taskId))).at(0);
      const kept = new Map([...parseDeliverables(row?.deliverables), ...fresh].map((item) => [item.path, item]));
      await db.update(tasks).set({ deliverables: JSON.stringify([...kept.values()].slice(-MAX_KEPT)) })
        .where(and(eq(tasks.id, taskId), ...where));
    });
  }
  return missing.length ? `成品清单里这几个不是现有的文件，没有列上：${missing.join("、")}。改对路径再调一次就会补上。` : null;
}
