// 「这条任务是哪个 Bot 派的」（docs/bots.md §8：多人模式下显示「某某的 Bot · 名字」）。任务列表、详情、事件流都带它
// （task-store.ts enrichTasks）。Bot 本身是私有的，这里只给显示用的名字和头像 —— 项目成员看得到来源，进不了 Bot。
import { inArray } from "drizzle-orm";
import type { BotSource } from "@navi/shared/bot";
import { db } from "../db/index.js";
import { users } from "../db/schema.js";
import { isMultiUser } from "../auth/mode.js";
import { botOfTask } from "./registry.js";

/** 每条任务 id → 派它的 Bot 的来源；不是 Bot 派的不在表里。 */
export async function botSourcesOf(rows: { id: string; dispatchedBy?: string | null }[]): Promise<Map<string, BotSource>> {
  const found = (await Promise.all(rows.map(async (row) => [row.id, await botOfTask(row.dispatchedBy)] as const)))
    .filter((entry): entry is [string, NonNullable<(typeof entry)[1]>] => !!entry[1]);
  if (!found.length) return new Map();
  const multiUser = await isMultiUser();
  const ownerIds = [...new Set(found.map(([, bot]) => bot.ownerUserId).filter((owner): owner is string => !!owner))];
  const names = new Map(multiUser && ownerIds.length
    ? (await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ownerIds))).map((user) => [user.id, user.name] as const)
    : []);
  return new Map(found.map(([taskId, bot]) => {
    const ownerName = multiUser && bot.ownerUserId ? names.get(bot.ownerUserId) ?? null : null;
    return [taskId, {
      botId: bot.id, name: bot.name, avatar: bot.avatar, ownerName,
      label: ownerName ? `${ownerName}的 Bot · ${bot.name}` : `Bot · ${bot.name}`,
    }];
  }));
}
