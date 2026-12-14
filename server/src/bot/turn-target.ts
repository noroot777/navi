// 用户这句话派出去的活交给谁（docs/bots.md §2 ④）：按这句话的方向身份记，派活时凭身份取。
//
// 为什么不是 Bot 上的一个全局值：一句话送进对话不止一条路 —— 起一轮（orchestrator）、插进正在跑的那一轮（原生引导，
// task-steer.ts）。后一条路上新的一句还没被 CLI 收下时，上一句引出的工具调用还在路上；全局值一改，那次派活就交给了
// 新一句的人，新一句没送进去再放回旧值，已经建出来的任务也撤不回，迟到的放回还会盖掉更后面一句的。
// 所以每一句各记一行（bot_turn_targets，键 = 它的 directionToken —— Bot 每收到一句话就换一个，同一个身份也是 complete_task
// 认的那个），派活工具带上它收到的那句话的身份，取的就是那一句的；撤也只撤自己那一行。
import { and, desc, eq, notInArray } from "drizzle-orm";
import type { DispatchRunTarget } from "@navi/shared/dispatch-target";
import { db } from "../db/index.js";
import { botTurnTargets } from "../db/schema.js";
import { now } from "../util.js";
import type { BotRow } from "./registry.js";

/** 每个 Bot 留最近几句的（还在路上的工具调用只会来自最近这几句）。 */
const KEEP = 20;

/** 这一句送进对话之前：记下它派出去的活交给谁（没 @ = null）。 */
export async function noteBotInputTarget(bot: Pick<BotRow, "id">, directionToken: string, target: DispatchRunTarget | null): Promise<void> {
  await db.insert(botTurnTargets).values({ directionToken, botId: bot.id, target, createdAt: now() })
    .onConflictDoUpdate({ target: botTurnTargets.directionToken, set: { target } });
  const recent = db.select({ token: botTurnTargets.directionToken }).from(botTurnTargets)
    .where(eq(botTurnTargets.botId, bot.id)).orderBy(desc(botTurnTargets.createdAt)).limit(KEEP);
  await db.delete(botTurnTargets).where(and(eq(botTurnTargets.botId, bot.id), notInArray(botTurnTargets.directionToken, recent)));
}

/** 这一句没送进去：撤掉它自己那一行（别的句子的不碰）。 */
export async function dropBotInputTarget(directionToken: string): Promise<void> {
  await db.delete(botTurnTargets).where(eq(botTurnTargets.directionToken, directionToken));
}

/** 派活时：这句话（身份）派出去的交给谁。undefined = 不认得这个身份（不是这个 Bot 收到过的、或太早了）。 */
export async function botInputTarget(bot: Pick<BotRow, "id">, directionToken: string): Promise<DispatchRunTarget | null | undefined> {
  const row = (await db.select({ target: botTurnTargets.target }).from(botTurnTargets)
    .where(and(eq(botTurnTargets.directionToken, directionToken), eq(botTurnTargets.botId, bot.id)))).at(0);
  return row ? row.target ?? null : undefined;
}

export async function deleteBotInputTargets(botId: string): Promise<void> {
  await db.delete(botTurnTargets).where(eq(botTurnTargets.botId, botId));
}
