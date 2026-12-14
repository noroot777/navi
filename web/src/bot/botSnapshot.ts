import type { BotView } from "@navi/shared/bot";

// Bot 列表的快照怎么并进手上那一份（useBots.ts）。
//
// GET /bots 跟实时事件、本页写入之间没有到达顺序保证：一发列表请求出门之后，对话开始干活的 task.status、
// 本页刚建好的 Bot 都可能先到，而那份快照生成得更早。整表替换会把它们回滚（绿点亮了又灭、刚建的 Bot
// 从窄栏消失）。Bot 自己的 updatedAt 管不到对话状态，所以不按版本比，按**本地落账的序号**比：
// 每一笔实时事件、本页写入都领一个递增的号记在那个 Bot 上；请求出门时记下当时的号，快照回来时
// 号比它新的那几行留本地的，别的照快照。

export type BotLedger = {
  /** 下一笔本地落账的号从这里领。 */
  seq: number;
  /** Bot id → 最后一次被事件或本页写入改到的号。 */
  touched: Map<string, number>;
  /** Bot id → 本页删掉它时的号。 */
  removed: Map<string, number>;
};

export function createBotLedger(): BotLedger {
  return { seq: 0, touched: new Map(), removed: new Map() };
}

export function touchBot(ledger: BotLedger, botId: string): void {
  ledger.removed.delete(botId);
  ledger.touched.set(botId, ++ledger.seq);
}

export function dropBot(ledger: BotLedger, botId: string): void {
  ledger.touched.delete(botId);
  ledger.removed.set(botId, ++ledger.seq);
}

/** startedAt = 这发请求出门时的 ledger.seq。 */
export function mergeBotSnapshot(current: BotView[], fetched: BotView[], startedAt: number, ledger: BotLedger): BotView[] {
  const after = (map: Map<string, number>, botId: string) => (map.get(botId) ?? -1) > startedAt;
  const local = new Map(current.map((bot) => [bot.id, bot] as const));
  const merged = fetched
    .filter((row) => !after(ledger.removed, row.id))
    .map((row) => after(ledger.touched, row.id) ? local.get(row.id) ?? row : row);
  const seen = new Set(merged.map((bot) => bot.id));
  // 请求出门之后本页才建出来的：快照里还没有它，不是它没了。
  const fresher = current.filter((bot) => !seen.has(bot.id) && after(ledger.touched, bot.id));
  return [...merged, ...fresher];
}
