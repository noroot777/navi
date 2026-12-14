// 「这条任务是哪个 Bot 派的」（docs/bots.md §8：多人模式下显示「某某的 Bot · 名字」）。任务列表、详情、事件流都带它
// （task-store.ts enrichTasks）。Bot 本身是私有的，这里只给显示用的名字和头像 —— 项目成员看得到来源，进不了 Bot。
import { inArray } from "drizzle-orm";
import type { BotSource } from "@navi/shared/bot";
import { db } from "../db/index.js";
import { botTombstones, users } from "../db/schema.js";
import { isMultiUser } from "../auth/mode.js";
import { botOfTask } from "./registry.js";

type SourceBot = Pick<BotSource, "botId" | "name" | "avatar"> & { ownerUserId: string | null; deleted?: true };

/** 派它的 Bot：还在的读 Bot 本身，删掉了的读它留下的墓碑（routes.ts 删除时记的）。 */
async function sourceBots(rows: { id: string; dispatchedBy?: string | null }[]): Promise<[string, SourceBot][]> {
  const live = await Promise.all(rows.map(async (row) => [row, await botOfTask(row.dispatchedBy)] as const));
  const missing = [...new Set(live.flatMap(([row, bot]) => !bot && row.dispatchedBy ? [row.dispatchedBy] : []))];
  const gone = new Map(missing.length
    ? (await db.select().from(botTombstones).where(inArray(botTombstones.taskId, missing))).map((stone) => [stone.taskId, stone] as const)
    : []);
  return live.flatMap(([row, bot]): [string, SourceBot][] => {
    if (bot) return [[row.id, { botId: bot.id, name: bot.name, avatar: bot.avatar, ownerUserId: bot.ownerUserId }]];
    const stone = row.dispatchedBy ? gone.get(row.dispatchedBy) : undefined;
    return stone ? [[row.id, { botId: stone.botId, name: stone.name, avatar: stone.avatar, ownerUserId: stone.ownerUserId, deleted: true }]] : [];
  });
}

/** 每条任务 id → 派它的 Bot 的来源；不是 Bot 派的不在表里。 */
export async function botSourcesOf(rows: { id: string; dispatchedBy?: string | null }[]): Promise<Map<string, BotSource>> {
  const found = await sourceBots(rows);
  if (!found.length) return new Map();
  const multiUser = await isMultiUser();
  const ownerIds = [...new Set(found.map(([, bot]) => bot.ownerUserId).filter((owner): owner is string => !!owner))];
  const names = new Map(multiUser && ownerIds.length
    ? (await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ownerIds))).map((user) => [user.id, user.name] as const)
    : []);
  return new Map(found.map(([taskId, bot]) => {
    const ownerName = multiUser && bot.ownerUserId ? names.get(bot.ownerUserId) ?? null : null;
    return [taskId, {
      botId: bot.botId, name: bot.name, avatar: bot.avatar, ownerName,
      label: ownerName ? `${ownerName}的 Bot · ${bot.name}` : `Bot · ${bot.name}`,
      ...(bot.deleted ? { deleted: true as const } : {}),
    }];
  }));
}
