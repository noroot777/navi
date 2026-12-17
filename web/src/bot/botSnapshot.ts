import type { TaskStatus } from "@navi/shared";
import type { BotView } from "@navi/shared/bot";

// Bot 列表的三样东西各认各的来源（useBots.ts）：
//
//  · **资料与存在**（名字、头像、设置；有没有这个 Bot）：只认服务端。来源是 GET /bots 的快照和本页写入的返回值。
//    GET 跟实时信号没有到达顺序保证，所以一发快照出门之后 Bot 本身又变过（别的页面建 / 改 / 删发来
//    `bots.changed`，或者本页刚写过），这份快照就**整份不算数**：那一下信号已经让追平记了欠账，
//    下一趟必定在它之后出门、带着新资料回来（lib/catchUp.ts 的单飞 + 欠账）。不拼行、不按字段猜谁新。
//  · **对话状态**（窄栏的「在干活」，以及「还没看」要比的那两个时刻）：对话任务的 task.status / task.updated
//    事件。按对话任务 id 记下最后一笔和它到达的先后，跟资料各管各的 —— 收到时 Bot 还没入列也照记，等它入列时用上。
//  · 两者的先后都用同一个**到达序号**比：每一笔信号、每一发请求出门都看一眼它。快照或写入结果
//    记下自己是在哪个序号时拿到的（asOf），状态事件比它晚到的就盖过它带来的状态。

export type BotRow = { bot: BotView; asOf: number };

/** 事件带来的对话任务时刻；不带（老事件形状）就沿用快照里的。 */
export type ConversationTimes = { updatedAt: string; endedAt?: string | null };
type ConversationNote = { status: TaskStatus; times: ConversationTimes | null; seq: number };

export type BotLedger = {
  seq: number;
  /** 最后一次「Bot 本身变了」的序号。比它早出门的快照不算数。 */
  entityAt: number;
  /** 对话任务 id → 最后一笔状态事件和它的序号。 */
  status: Map<string, ConversationNote>;
};

export function createBotLedger(): BotLedger {
  return { seq: 0, entityAt: 0, status: new Map() };
}

/** 别处建 / 改 / 删了 Bot，或者本页写过：返回这一笔的序号。 */
export function noteEntityChange(ledger: BotLedger): number {
  ledger.entityAt = ++ledger.seq;
  return ledger.entityAt;
}

export function noteConversationStatus(ledger: BotLedger, taskId: string, status: TaskStatus, times: ConversationTimes | null = null): void {
  ledger.status.set(taskId, { status, times, seq: ++ledger.seq });
}

/** 一发快照出门之后 Bot 本身没再变过，才算数。startedAt = 出门时的 ledger.seq。 */
export function snapshotIsCurrent(ledger: BotLedger, startedAt: number): boolean {
  return startedAt >= ledger.entityAt;
}

/** 认下一份算数的快照。比它出门还早的状态事件它已经包含了，扔掉；晚到的留着，下面照样盖。 */
export function applySnapshot(ledger: BotLedger, fetched: BotView[], startedAt: number): BotRow[] {
  for (const [taskId, entry] of ledger.status) if (entry.seq <= startedAt) ledger.status.delete(taskId);
  return fetched.map((bot) => ({ bot, asOf: startedAt }));
}

export function upsertRow(rows: BotRow[], bot: BotView, asOf: number): BotRow[] {
  return rows.some((row) => row.bot.id === bot.id)
    ? rows.map((row) => row.bot.id === bot.id ? { bot, asOf } : row)
    : [...rows, { bot, asOf }];
}

export function withConversationStatus(rows: BotRow[], ledger: BotLedger): BotView[] {
  return rows.map(({ bot, asOf }) => {
    const event = ledger.status.get(bot.taskId);
    if (!event || event.seq <= asOf) return bot;
    const updatedAt = event.times?.updatedAt ?? bot.conversationUpdatedAt;
    const endedAt = event.times && event.times.endedAt !== undefined ? event.times.endedAt : bot.conversationEndedAt;
    if (event.status === bot.conversationStatus && updatedAt === bot.conversationUpdatedAt && endedAt === bot.conversationEndedAt) return bot;
    return { ...bot, conversationStatus: event.status, conversationUpdatedAt: updatedAt, conversationEndedAt: endedAt };
  });
}
