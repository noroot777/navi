// Bot 记忆的读写（docs/bots.md §3）。所有改动都走 `commit` 这一个口子：同一笔事务里读整本、算出要写的、
// 核对上限、落行、记一条历史。上限、历史、事件因此只有一份实现，Bot 的工具、用户的手动增删改、快满时的
// 整理、撤销四条路不会各写各的。
//
// 撤销按历史倒回去：每条记忆改动前后的样子都在 entries 里，撤销要求它**现在还是那次改完的样子**——
// 之后又被改过就拒（先撤后面那次），不去猜怎么合并两次改动。撤销本身也记一条历史，所以还能再撤回来。
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import {
  BOT_MEMORY_LIMIT, memoryTextProblem, normalizeMemoryText,
  type BotMemoryActor, type BotMemoryBook, type BotMemoryChangeView, type BotMemoryOp, type BotMemorySource,
  type BotMemoryState, type BotMemoryStatus, type BotMemoryTurnSummary, type BotMemoryView,
} from "@navi/shared/bot-memory";
import { bus } from "../bus.js";
import { db } from "../db/index.js";
import { botMemories, botMemoryChanges, tasks, type BotMemoryEntry } from "../db/schema.js";
import { id, now } from "../util.js";
import type { BotRow } from "./registry.js";
import { idLikeTokens, WORK_STATE_REFUSAL, workStateKind } from "./memory-rules.js";

export type MemoryRow = typeof botMemories.$inferSelect;
type ChangeRow = typeof botMemoryChanges.$inferSelect;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export class BotMemoryError extends Error {
  readonly status: 400 | 404 | 409;
  /** 意思相近、要 Bot 先表态的那几条。 */
  readonly similar?: { no: number; text: string }[];
  constructor(message: string, status: 400 | 404 | 409 = 400, similar?: { no: number; text: string }[]) {
    super(message);
    this.name = "BotMemoryError";
    this.status = status;
    if (similar) this.similar = similar;
  }
}

export const MEMORY_FULL = `记忆已满（${BOT_MEMORY_LIMIT} 条）：先合并或删除几条，再记新的。`;

/** 一次改动里要写成的样子。没有 `memoryId` = 新增一条。 */
export type MemoryWrite = { memoryId?: string; text: string; status: BotMemoryStatus };

export interface ChangeSpec {
  op: BotMemoryOp;
  actor: BotMemoryActor;
  source: BotMemorySource | null;
  reason?: string | null;
  undoOf?: string | null;
}

const stateOf = (row: { text: string; status: BotMemoryStatus } | undefined): BotMemoryState =>
  !row || row.status === "retracted" ? null : { text: row.text, status: row.status };

const sameState = (a: BotMemoryState, b: BotMemoryState) =>
  a === null || b === null ? a === b : a.text === b.text && a.status === b.status;

/**
 * 唯一的写入口。`decide` 在事务里拿到这个 Bot 的全部记忆（含归档），返回要写成的样子；抛 BotMemoryError 就整笔作废。
 * 在用的条数只许在上限以内变多：整理、删除让它变少总是可以的。
 */
export async function commit(
  bot: Pick<BotRow, "id" | "taskId">,
  spec: ChangeSpec,
  decide: (rows: MemoryRow[], transaction: Transaction) => MemoryWrite[] | Promise<MemoryWrite[]>,
): Promise<BotMemoryChangeView> {
  const at = now();
  const change = await db.transaction(async (transaction) => {
    const rows = await transaction.select().from(botMemories).where(eq(botMemories.botId, bot.id));
    const writes = await decide(rows, transaction);
    if (!writes.length) throw new BotMemoryError("没有要改的", 400);
    const byId = new Map(rows.map((row) => [row.id, row] as const));
    const activeBefore = rows.filter((row) => row.status === "active").length;
    const statusAfter = new Map(rows.map((row) => [row.id, row.status] as const));
    let added = 0;
    for (const write of writes) {
      if (write.memoryId) statusAfter.set(write.memoryId, write.status);
      else if (write.status === "active") added += 1;
    }
    const activeAfter = [...statusAfter.values()].filter((status) => status === "active").length + added;
    if (activeAfter > BOT_MEMORY_LIMIT && activeAfter > activeBefore) throw new BotMemoryError(MEMORY_FULL, 409);

    let nextNo = rows.reduce((max, row) => Math.max(max, row.no), 0) + 1;
    const source = sourceColumns(spec.source);
    const entries: BotMemoryEntry[] = [];
    for (const write of writes) {
      const text = normalizeMemoryText(write.text);
      const prior = write.memoryId ? byId.get(write.memoryId) : undefined;
      if (write.memoryId && !prior) throw new BotMemoryError("这条记忆不存在", 404);
      // 内容变了才换来源：删除、归档不改「是哪句话让它记下的」。
      const reworded = !prior || prior.text !== text || (prior.status !== "active" && write.status === "active");
      if (prior) {
        await transaction.update(botMemories)
          .set({ text, status: write.status, updatedAt: at, ...(reworded ? source : {}) })
          .where(eq(botMemories.id, prior.id));
        entries.push({ memoryId: prior.id, no: prior.no, before: stateOf(prior), after: stateOf({ text, status: write.status }) });
      } else {
        const row = { id: id(), botId: bot.id, no: nextNo++, text, status: write.status, ...source, createdAt: at, updatedAt: at };
        await transaction.insert(botMemories).values(row);
        entries.push({ memoryId: row.id, no: row.no, before: null, after: stateOf(row) });
      }
    }
    const row: ChangeRow = {
      id: id(), botId: bot.id, op: spec.op, actor: spec.actor, at, ...source,
      reason: spec.reason?.trim() || null, entries, undoOf: spec.undoOf ?? null, undoneBy: null,
    };
    await transaction.insert(botMemoryChanges).values(row);
    if (spec.undoOf) await transaction.update(botMemoryChanges).set({ undoneBy: row.id }).where(eq(botMemoryChanges.id, spec.undoOf));
    return row;
  }, { behavior: "immediate" });
  bus.publish({
    type: "bot.memory", taskId: bot.taskId, botId: bot.id,
    turn: spec.source ? { sessionId: spec.source.sessionId, turnStartedAt: spec.source.turnStartedAt } : null,
  });
  return changeView(change);
}

function sourceColumns(source: BotMemorySource | null) {
  return {
    sourceSessionId: source?.sessionId ?? null,
    sourceTurnStartedAt: source?.turnStartedAt ?? null,
    sourceSeq: source?.seq ?? null,
    sourceQuote: source?.quote ?? null,
  };
}

function sourceOf(row: Pick<MemoryRow, "sourceSessionId" | "sourceTurnStartedAt" | "sourceSeq" | "sourceQuote">): BotMemorySource | null {
  return row.sourceSessionId && row.sourceTurnStartedAt
    ? { sessionId: row.sourceSessionId, turnStartedAt: row.sourceTurnStartedAt, seq: row.sourceSeq, quote: row.sourceQuote }
    : null;
}

export function memoryView(row: MemoryRow): BotMemoryView {
  return { id: row.id, no: row.no, text: row.text, status: row.status, source: sourceOf(row), createdAt: row.createdAt, updatedAt: row.updatedAt };
}

function changeView(row: ChangeRow): BotMemoryChangeView {
  return {
    id: row.id, op: row.op, actor: row.actor, at: row.at, source: sourceOf(row), reason: row.reason,
    entries: row.entries, undoOf: row.undoOf, undoneBy: row.undoneBy,
  };
}

// ── 读 ───────────────────────────────────────────────────────────────────────

/** 在用的那几条，最近改过的在前。 */
export async function activeMemories(botId: string): Promise<MemoryRow[]> {
  return db.select().from(botMemories)
    .where(and(eq(botMemories.botId, botId), eq(botMemories.status, "active")))
    .orderBy(desc(botMemories.updatedAt), desc(botMemories.no));
}

export async function memoryBook(botId: string): Promise<BotMemoryBook> {
  const items = (await activeMemories(botId)).map(memoryView);
  return { items, count: items.length, limit: BOT_MEMORY_LIMIT };
}

/** 归档：删掉的（含整理删掉、合并掉的），最近的在前。 */
export async function archivedMemories(botId: string): Promise<BotMemoryView[]> {
  return (await db.select().from(botMemories)
    .where(and(eq(botMemories.botId, botId), eq(botMemories.status, "archived")))
    .orderBy(desc(botMemories.updatedAt))).map(memoryView);
}

/**
 * 改动历史，最近的在前；`before` = 只要这一次改动之前的（翻页，给上一页最后那条的 id）。
 * 按落库先后排（rowid），不按时刻：同一毫秒里的几次改动时刻一样，先后照样分得清。
 */
export async function memoryHistory(botId: string, opts: { limit: number; before?: string | null; memoryId?: string | null }): Promise<BotMemoryChangeView[]> {
  const rows = await db.select().from(botMemoryChanges)
    .where(and(
      eq(botMemoryChanges.botId, botId),
      opts.before ? sql`rowid < (SELECT rowid FROM bot_memory_changes WHERE id = ${opts.before})` : undefined,
    ))
    .orderBy(sql`rowid DESC`)
    .limit(opts.memoryId ? 2000 : opts.limit);
  const picked = opts.memoryId ? rows.filter((row) => row.entries.some((entry) => entry.memoryId === opts.memoryId)).slice(0, opts.limit) : rows;
  return picked.map(changeView);
}

/**
 * 每个回合记住 / 改了几条（回复下面那行淡字）。只算 Bot 自己在回合里做的、还没被撤销的；
 * `sessionId` 给了就只看这条会话。
 */
export async function memoryTurnSummaries(botId: string, sessionId?: string | null): Promise<BotMemoryTurnSummary[]> {
  const rows = await db.select().from(botMemoryChanges).where(and(
    eq(botMemoryChanges.botId, botId),
    isNotNull(botMemoryChanges.sourceTurnStartedAt),
    isNull(botMemoryChanges.undoneBy),
    sessionId ? eq(botMemoryChanges.sourceSessionId, sessionId) : isNotNull(botMemoryChanges.sourceSessionId),
  )).orderBy(sql`rowid`);
  const turns = new Map<string, BotMemoryTurnSummary>();
  for (const row of rows) {
    const key = `${row.sourceSessionId}\u0000${row.sourceTurnStartedAt}`;
    const turn = turns.get(key) ?? {
      sessionId: row.sourceSessionId!, turnStartedAt: row.sourceTurnStartedAt!, seq: row.sourceSeq, added: 0, changed: 0,
    };
    for (const entry of row.entries) {
      if (entry.before === null && entry.after?.status === "active") turn.added += 1;
      else turn.changed += 1;
    }
    turns.set(key, turn);
  }
  return [...turns.values()];
}

// ── 写：用户手动 / 撤销 ───────────────────────────────────────────────────────

function checkedText(value: unknown): string {
  if (typeof value !== "string") throw new BotMemoryError("text 要是一句话");
  const problem = memoryTextProblem(value);
  if (problem) throw new BotMemoryError(problem);
  return normalizeMemoryText(value);
}

/** Bot、整理写的字多一道闸：像工作状态的拒（用户手写的不拦，用户说了算）。 */
export async function checkedMemoryText(value: unknown): Promise<string> {
  const text = checkedText(value);
  const kind = workStateKind(text) ?? (await mentionsTaskId(text) ? "任务 id" : null);
  if (kind) throw new BotMemoryError(WORK_STATE_REFUSAL(kind));
  return text;
}

async function mentionsTaskId(text: string): Promise<boolean> {
  const tokens = idLikeTokens(text);
  if (!tokens.length) return false;
  return (await db.select({ id: tasks.id }).from(tasks).where(inArray(tasks.id, tokens)).limit(1)).length > 0;
}

const liveRow = (rows: MemoryRow[], match: (row: MemoryRow) => boolean, label: string): MemoryRow => {
  const row = rows.find(match);
  if (!row || row.status !== "active") throw new BotMemoryError(`${label}不在记忆里（可能已经删了）`, 404);
  return row;
};

export async function userAddMemory(bot: BotRow, value: unknown): Promise<BotMemoryChangeView> {
  const text = checkedText(value);
  return commit(bot, { op: "add", actor: "user", source: null }, (rows) => {
    const same = rows.find((row) => row.status === "active" && row.text === text);
    if (same) throw new BotMemoryError(`已经记着这一句了（#${same.no}）`, 409);
    return [{ text, status: "active" }];
  });
}

export async function userEditMemory(bot: BotRow, memoryId: string, value: unknown): Promise<BotMemoryChangeView> {
  const text = checkedText(value);
  return commit(bot, { op: "edit", actor: "user", source: null }, (rows) => {
    const row = liveRow(rows, (candidate) => candidate.id === memoryId, "这条");
    if (row.text === text) throw new BotMemoryError("跟原来一样，没有要改的");
    return [{ memoryId: row.id, text, status: "active" }];
  });
}

export async function userDeleteMemory(bot: BotRow, memoryId: string): Promise<BotMemoryChangeView> {
  return commit(bot, { op: "delete", actor: "user", source: null }, (rows) => {
    const row = liveRow(rows, (candidate) => candidate.id === memoryId, "这条");
    return [{ memoryId: row.id, text: row.text, status: "archived" }];
  });
}

/** 撤销一次改动：每条记忆都还得是那次改完的样子，才能倒回改之前。 */
export async function undoMemoryChange(bot: BotRow, changeId: string): Promise<BotMemoryChangeView> {
  return commit(bot, { op: "undo", actor: "user", source: null, undoOf: changeId }, async (rows, transaction) => {
    const [target] = await transaction.select().from(botMemoryChanges)
      .where(and(eq(botMemoryChanges.id, changeId), eq(botMemoryChanges.botId, bot.id)));
    if (!target) throw new BotMemoryError("没有这次改动", 404);
    if (target.undoneBy) throw new BotMemoryError("这次改动已经撤销过了", 409);
    const byId = new Map(rows.map((row) => [row.id, row] as const));
    return target.entries.map((entry) => {
      const row = byId.get(entry.memoryId);
      if (!row || !sameState(stateOf(row), entry.after)) {
        throw new BotMemoryError(`#${entry.no} 在这次之后又改过：先撤销后面那次`, 409);
      }
      return entry.before
        ? { memoryId: row.id, text: entry.before.text, status: entry.before.status }
        : { memoryId: row.id, text: row.text, status: "retracted" as const };
    });
  });
}

/** 删 Bot 时连记忆和历史一起删。 */
export async function deleteBotMemory(botId: string): Promise<void> {
  await db.transaction(async (transaction) => {
    await transaction.delete(botMemories).where(eq(botMemories.botId, botId));
    await transaction.delete(botMemoryChanges).where(eq(botMemoryChanges.botId, botId));
  }, { behavior: "immediate" });
}
