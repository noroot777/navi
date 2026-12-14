// Bot 记忆的读写（docs/bots.md §3）。所有改动都走 `commit` 这一个口子：同一笔事务里读整本、算出要写的、
// 核对上限、落行、记一条历史。上限、历史、事件因此只有一份实现，Bot 的工具、用户的手动增删改、快满时的
// 整理、撤销四条路不会各写各的。
//
// 撤销按历史倒回去：每条记忆改动前后的样子（正文、状态、来源）都在 entries 里，撤销要求它**现在还是那次改完的
// 样子**——之后又被改过就拒（先撤后面那次），不去猜怎么合并两次改动。撤销本身也记一条历史，所以还能再撤回来；
// 一次改动现在算不算数要顺着整条撤销链看（`effectiveChanges`），不能只看它自己有没有被撤过。
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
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

/**
 * 一次改动里要写成的样子。没有 `memoryId` = 新增一条。`source` 不给 = 内容变了就记成这次改动的来源、没变就留着原来的；
 * 给了就照它写（撤销把来源倒回去）。
 */
export type MemoryWrite = { memoryId?: string; text: string; status: BotMemoryStatus; source?: BotMemorySource | null };

export interface ChangeSpec {
  op: BotMemoryOp;
  actor: BotMemoryActor;
  source: BotMemorySource | null;
  reason?: string | null;
  undoOf?: string | null;
  /** 事件里报给哪个回合；不给就是这次改动自己的来源。撤销报的是被撤那次改动的原回合（它那行「记住了 N 条」变了）。 */
  turn?: { sessionId: string; turnStartedAt: string } | null;
}

const stateOf = (row: { text: string; status: BotMemoryStatus; source: BotMemorySource | null } | undefined): BotMemoryState =>
  !row || row.status === "retracted" ? null : { text: row.text, status: row.status, source: row.source };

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
    // 同一条在一次改动里只能写一次：写两次，后一次会盖掉前一次（合并结果被自己归档），历史也对不上。
    const targets = writes.flatMap((write) => write.memoryId ? [write.memoryId] : []);
    if (new Set(targets).size !== targets.length) throw new BotMemoryError("同一条记忆在一次改动里只能出现一次");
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
    const entries: BotMemoryEntry[] = [];
    for (const write of writes) {
      const text = normalizeMemoryText(write.text);
      const prior = write.memoryId ? byId.get(write.memoryId) : undefined;
      if (write.memoryId && !prior) throw new BotMemoryError("这条记忆不存在", 404);
      // 内容变了才换来源：删除、归档不改「是哪句话让它记下的」。
      const reworded = !prior || prior.text !== text || (prior.status !== "active" && write.status === "active");
      const source = write.source !== undefined ? write.source : reworded ? spec.source : sourceOf(prior!);
      if (prior) {
        await transaction.update(botMemories)
          .set({ text, status: write.status, updatedAt: at, ...sourceColumns(source) })
          .where(eq(botMemories.id, prior.id));
        entries.push({ memoryId: prior.id, no: prior.no, before: stateOf(memoryView(prior)), after: stateOf({ text, status: write.status, source }) });
      } else {
        const row = { id: id(), botId: bot.id, no: nextNo++, text, status: write.status, ...sourceColumns(source), createdAt: at, updatedAt: at };
        await transaction.insert(botMemories).values(row);
        entries.push({ memoryId: row.id, no: row.no, before: null, after: stateOf({ text, status: write.status, source }) });
      }
    }
    const row: ChangeRow = {
      id: id(), botId: bot.id, op: spec.op, actor: spec.actor, at, ...sourceColumns(spec.source),
      reason: spec.reason?.trim() || null, entries, undoOf: spec.undoOf ?? null, undoneBy: null,
    };
    await transaction.insert(botMemoryChanges).values(row);
    if (spec.undoOf) await transaction.update(botMemoryChanges).set({ undoneBy: row.id }).where(eq(botMemoryChanges.id, spec.undoOf));
    return row;
  }, { behavior: "immediate" });
  bus.publish({
    type: "bot.memory", taskId: bot.taskId, botId: bot.id,
    turn: spec.turn !== undefined ? spec.turn : turnOf(spec.source),
  });
  return changeView(change, true);
}

const turnOf = (source: BotMemorySource | null) => source ? { sessionId: source.sessionId, turnStartedAt: source.turnStartedAt } : null;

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

function changeView(row: ChangeRow, effective: boolean): BotMemoryChangeView {
  return {
    id: row.id, op: row.op, actor: row.actor, at: row.at, source: sourceOf(row), reason: row.reason,
    entries: row.entries, undoOf: row.undoOf, undoneBy: row.undoneBy, effective,
  };
}

/**
 * 这个 Bot 的每次改动现在算不算数：没被撤销，或者撤销它的那一次自己又不算数了（被再撤回来）。
 * 撤销的撤销只给中间那次记 undoneBy，最早那次的 undoneBy 一直留着 —— 只看自己那一位会把恢复回来的改动永远漏掉。
 */
async function effectiveChanges(botId: string, reader: Transaction | typeof db = db): Promise<(changeId: string) => boolean> {
  const undoneBy = new Map((await reader.select({ id: botMemoryChanges.id, undoneBy: botMemoryChanges.undoneBy })
    .from(botMemoryChanges).where(eq(botMemoryChanges.botId, botId))).map((row) => [row.id, row.undoneBy] as const));
  const memo = new Map<string, boolean>();
  const effective = (changeId: string): boolean => {
    const known = memo.get(changeId);
    if (known !== undefined) return known;
    // 撤销链按时间往后长，不会成环；从链尾往回算。
    const chain: string[] = [];
    let cursor: string | null | undefined = changeId;
    while (cursor && !memo.has(cursor)) {
      chain.push(cursor);
      cursor = undoneBy.get(cursor) ?? null;
    }
    let next = cursor ? memo.get(cursor)! : null;
    for (const id of chain.reverse()) {
      const value: boolean = next === null ? true : !next;
      memo.set(id, value);
      next = value;
    }
    return memo.get(changeId)!;
  };
  return effective;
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
      opts.memoryId
        ? sql`EXISTS (SELECT 1 FROM json_each(${botMemoryChanges.entries}) WHERE json_extract(json_each.value, '$.memoryId') = ${opts.memoryId})`
        : undefined,
    ))
    .orderBy(sql`rowid DESC`)
    .limit(opts.limit);
  const effective = await effectiveChanges(botId);
  return rows.map((row) => changeView(row, effective(row.id)));
}

/**
 * 每个回合记住 / 改了几条（回复下面那行淡字）。只算 Bot 自己在回合里做的、现在还算数的（按整条撤销链）；
 * `sessionId` 给了就只看这条会话。
 */
export async function memoryTurnSummaries(botId: string, sessionId?: string | null): Promise<BotMemoryTurnSummary[]> {
  const rows = await db.select().from(botMemoryChanges).where(and(
    eq(botMemoryChanges.botId, botId),
    isNotNull(botMemoryChanges.sourceTurnStartedAt),
    sessionId ? eq(botMemoryChanges.sourceSessionId, sessionId) : isNotNull(botMemoryChanges.sourceSessionId),
  )).orderBy(sql`rowid`);
  const effective = await effectiveChanges(botId);
  const turns = new Map<string, BotMemoryTurnSummary>();
  for (const row of rows.filter((candidate) => effective(candidate.id))) {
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

/** 撤销一次改动：每条记忆都还得是那次改完的样子，才能倒回改之前（正文、状态、来源一起）。 */
export async function undoMemoryChange(bot: BotRow, changeId: string): Promise<BotMemoryChangeView> {
  return commit(bot, { op: "undo", actor: "user", source: null, undoOf: changeId, turn: await rootTurnOf(bot.id, changeId) }, async (rows, transaction) => {
    const [target] = await transaction.select().from(botMemoryChanges)
      .where(and(eq(botMemoryChanges.id, changeId), eq(botMemoryChanges.botId, bot.id)));
    if (!target) throw new BotMemoryError("没有这次改动", 404);
    // 判「已经撤过」看整条链：撤了又被撤回来的那次又算数了，可以再撤一次。
    if (!(await effectiveChanges(bot.id, transaction))(target.id)) throw new BotMemoryError("这次改动已经撤销过了", 409);
    const byId = new Map(rows.map((row) => [row.id, row] as const));
    return target.entries.map((entry) => {
      const row = byId.get(entry.memoryId);
      if (!row || !sameState(stateOf(memoryView(row)), entry.after)) {
        throw new BotMemoryError(`#${entry.no} 在这次之后又改过：先撤销后面那次`, 409);
      }
      return entry.before
        ? { memoryId: row.id, text: entry.before.text, status: entry.before.status, source: entry.before.source ?? null }
        : { memoryId: row.id, text: row.text, status: "retracted" as const };
    });
  });
}

/** 顺着撤销链找到最早那次真改动，它的来源回合就是这次撤销影响到的那一行「记住了 N 条」。 */
async function rootTurnOf(botId: string, changeId: string): Promise<{ sessionId: string; turnStartedAt: string } | null> {
  let cursor: string | null = changeId;
  for (let hops = 0; cursor && hops < 1000; hops += 1) {
    const [row] = await db.select().from(botMemoryChanges).where(and(eq(botMemoryChanges.id, cursor), eq(botMemoryChanges.botId, botId)));
    if (!row) return null;
    if (row.op !== "undo") return turnOf(sourceOf(row));
    cursor = row.undoOf;
  }
  return null;
}

/** 删 Bot 时连记忆和历史一起删。 */
export async function deleteBotMemory(botId: string): Promise<void> {
  await db.transaction(async (transaction) => {
    await transaction.delete(botMemories).where(eq(botMemories.botId, botId));
    await transaction.delete(botMemoryChanges).where(eq(botMemoryChanges.botId, botId));
  }, { behavior: "immediate" });
}
