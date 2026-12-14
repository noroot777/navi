// 飞书单聊交给哪个 Bot（docs/bots.md §9）：设置页「单聊交给」选的那一个；没选过、或选的那个删了，就是他第一个建的。
//
// 按 navi 账号记（owner key，同 binding.ts），不记在绑定上：换绑、换应用重绑都不该把这一项丢掉。
// Bot 只认主人自己的（bot/registry.ts botsOwnedBy）：多人模式下 Bot 私有。
import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { imDmBots } from "../db/schema-im.js";
import { botsOwnedBy, type BotRow } from "../bot/registry.js";
import { now } from "../util.js";

const ownerUserIdOf = (owner: string): string | null => owner || null;

/** 他名下按建的先后排的 Bot。 */
async function botsOf(owner: string): Promise<BotRow[]> {
  return (await botsOwnedBy(ownerUserIdOf(owner))).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/** 此刻单聊交给的那个 Bot；一个都没有是 null。 */
export async function dmBotOf(owner: string): Promise<BotRow | null> {
  const bots = await botsOf(owner);
  const chosen = (await db.select().from(imDmBots).where(eq(imDmBots.owner, owner))).at(0)?.botId;
  return bots.find((bot) => bot.id === chosen) ?? bots[0] ?? null;
}

/** 改成交给这个 Bot。返回 false = 不是他名下的 Bot。 */
export async function setDmBot(owner: string, botId: string): Promise<boolean> {
  if (!(await botsOf(owner)).some((bot) => bot.id === botId)) return false;
  await db.insert(imDmBots).values({ owner, botId, updatedAt: now() })
    .onConflictDoUpdate({ target: imDmBots.owner, set: { botId, updatedAt: now() } });
  return true;
}
