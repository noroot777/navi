// Bot 记忆的读写（docs/bots.md §3）。所有改动都走 `commit` 这一个口子：同一笔事务里读整本、算出要写的、
// 核对上限、落行、记一条历史。上限、历史、事件因此只有一份实现，Bot 的工具、用户的手动增删改、快满时的
// 整理、撤销四条路不会各写各的。
//
// 撤销按历史倒回去：每条记忆改动前后的样子（正文、状态、来源）都在 entries 里。「现在还是不是那次改完的样子」
// 不比正文（改走又改回同一句话，正文一样、历史不一样），比 `head`：每条记忆记着自己现在是哪次改动写成的，
// 撤销把它倒回那次之前的 head（entries 里的 `prev`）。之后又被别的改动碰过就拒（先撤后面那次），不去猜怎么合并。
// 撤销本身也记一条历史，所以还能再撤回来；但**每次改动只能被撤一次**（undoneBy 一旦写上不再改）：撤了又撤回来的
// 那次，要再撤就撤最后那一次撤销。这样撤销关系永远是一条直链，库里的正文、历史里的「算不算数」、回复下面的
// 「记住了 N 条」都顺着同一条链算（`effectiveChanges`），不会分叉成互相矛盾的几份。
//
// 每次写入都核对 Bot 还在（删 Bot 跟写入同在一把写锁下串行，见 `deleteBotWithMemory`）：请求进来时 Bot 在，
// 等模型那几十秒里可能已经被删了。
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import {
  BOT_MEMORY_LIMIT, memoryTextProblem, normalizeMemoryText,
  type BotMemoryActor, type BotMemoryBook, type BotMemoryChangeView, type BotMemoryOp, type BotMemorySource,
  type BotMemoryState, type BotMemoryStatus, type BotMemoryTidyResult, type BotMemoryTurnSummary, type BotMemoryView,
} from "@navi/shared/bot-memory";
import { bus } from "../bus.js";
import { db } from "../db/index.js";
import { LEGACY_BROKEN } from "../db/bot-memory-heads.js";
import { botMemories, botMemoryChanges, botMemorySeen, bots, tasks, type BotMemoryEntry } from "../db/schema.js";
import { id, now } from "../util.js";
import type { BotRow } from "./registry.js";
import { idLikeTokens, WORK_STATE_REFUSAL, workStateKind } from "./memory-rules.js";

export type MemoryRow = typeof botMemories.$inferSelect;
type ChangeRow = typeof botMemoryChanges.$inferSelect;
export type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export class BotMemoryError extends Error {
  readonly status: 400 | 404 | 409 | 503;
  /** 意思相近、要 Bot 先表态的那几条。 */
  readonly similar?: { no: number; text: string }[];
  /** 改、删的那条在调用方看到之后被改过：它现在的样子。 */
  current?: BotMemoryView;
  constructor(message: string, status: 400 | 404 | 409 | 503 = 400, similar?: { no: number; text: string }[]) {
    super(message);
    this.name = "BotMemoryError";
    this.status = status;
    if (similar) this.similar = similar;
  }
}

/** 调用方看到的不是这条现在的样子：拒，带回最新的让它重新决定。 */
export function movedOn(row: MemoryRow, message: string): BotMemoryError {
  const error = new BotMemoryError(message, 409);
  error.current = memoryView(row);
  return error;
}

export const MEMORY_FULL = `记忆已满（${BOT_MEMORY_LIMIT} 条）：先合并或删除几条，再记新的。`;

/** 本子在 `basedOn` 那一版之后又被改过（commit 据此拒，调用方按新的一版重算）。 */
export class BookMovedError extends BotMemoryError {
  constructor() {
    super("记忆本在核对期间被改过了", 409);
  }
}

/**
 * 一次改动里要写成的样子。没有 `memoryId` = 新增一条。`source` 不给 = 内容变了就记成这次改动的来源、没变就留着原来的；
 * 给了就照它写（撤销把来源倒回去）。`head` 不给 = 这次改动自己；撤销给的是倒回去的那一次。
 */
export type MemoryWrite = {
  memoryId?: string; text: string; status: BotMemoryStatus; source?: BotMemorySource | null; head?: string | null;
};

export interface ChangeSpec {
  op: BotMemoryOp;
  actor: BotMemoryActor;
  source: BotMemorySource | null;
  reason?: string | null;
  undoOf?: string | null;
  /** 事件里报给哪个回合；不给就是这次改动自己的来源。撤销报的是被撤那次改动的原回合（它那行「记住了 N 条」变了）。 */
  turn?: { sessionId: string; turnStartedAt: string } | null;
  /** 这次改动是照哪一版本子（`bookSnapshot` 的 revision）算出来的；落库时本子已经不是那一版就抛 BookMovedError。 */
  basedOn?: number;
  /** Bot 写的：发请求那一轮的回合凭证。落库时这一轮必须还是对话任务正在跑的那一轮（见 commit）。 */
  turnToken?: string | null;
}

const stateOf = (row: { text: string; status: BotMemoryStatus; source: BotMemorySource | null } | undefined): BotMemoryState =>
  !row || row.status === "retracted" ? null : { text: row.text, status: row.status, source: row.source };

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
  const changeId = id();
  const change = await db.transaction(async (transaction) => {
    const [alive] = await transaction.select({ id: bots.id }).from(bots).where(eq(bots.id, bot.id));
    if (!alive) throw new BotMemoryError("这个 Bot 已经删了", 404);
    // Bot 的写入凭的是请求进来时那一轮的身份：等模型、排队的这段时间里回合可能已经停了、换了，它当时看到的、
    // 当时的判断都不再算数。跟入口那道鉴权同一个判据（tasks.active_turn_token），只是在落库这一刻再核一遍。
    if (spec.actor === "bot") {
      const [task] = await transaction.select({ turn: tasks.activeTurnToken }).from(tasks).where(eq(tasks.id, bot.taskId));
      if (!spec.turnToken || task?.turn !== spec.turnToken) throw new BotMemoryError("没做：发这次改动的那一轮已经结束了", 409);
    }
    if (spec.basedOn !== undefined && await revisionOf(transaction, bot.id) !== spec.basedOn) throw new BookMovedError();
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
      const head = write.head !== undefined ? write.head : changeId;
      if (prior) {
        await transaction.update(botMemories)
          .set({ text, status: write.status, head, updatedAt: at, ...sourceColumns(source) })
          .where(eq(botMemories.id, prior.id));
        entries.push({
          memoryId: prior.id, no: prior.no, before: stateOf(memoryView(prior)), after: stateOf({ text, status: write.status, source }), prev: prior.head,
        });
      } else {
        const row = { id: id(), botId: bot.id, no: nextNo++, text, status: write.status, ...sourceColumns(source), head, createdAt: at, updatedAt: at };
        await transaction.insert(botMemories).values(row);
        entries.push({ memoryId: row.id, no: row.no, before: null, after: stateOf({ text, status: write.status, source }), prev: null });
      }
    }
    const row: ChangeRow = {
      id: changeId, botId: bot.id, op: spec.op, actor: spec.actor, at, ...sourceColumns(spec.source),
      reason: spec.reason?.trim() || null, entries, undoOf: spec.undoOf ?? null, undoneBy: null,
    };
    await transaction.insert(botMemoryChanges).values(row);
    if (spec.undoOf) {
      // 只给还没被撤过的写上：撤销关系是直链，写过的 undoneBy 不再改（decide 里已经拒过，这里再守一道）。
      const marked = await transaction.update(botMemoryChanges).set({ undoneBy: row.id })
        .where(and(eq(botMemoryChanges.id, spec.undoOf), isNull(botMemoryChanges.undoneBy))).returning({ id: botMemoryChanges.id });
      if (!marked.length) throw new BotMemoryError("这次改动已经撤销过了", 409);
    }
    return row;
  }, { behavior: "immediate" });
  bus.publish({
    type: "bot.memory", taskId: bot.taskId, botId: bot.id,
    turn: spec.turn !== undefined ? spec.turn : turnOf(spec.source),
  });
  return changeView(change, true);
}

/** 本子的版本：最后一次改动的落库序号。所有写都走 commit、每次都记一条历史，所以它变了 = 本子变了。 */
async function revisionOf(reader: Transaction | typeof db, botId: string): Promise<number> {
  const [row] = await reader.select({ revision: sql<number | null>`max(rowid)` }).from(botMemoryChanges).where(eq(botMemoryChanges.botId, botId));
  return row?.revision ?? 0;
}

/** 在用的那几条和此刻的版本，同一笔读出来：拿去核对（等模型）完再带着 revision 落库。 */
export async function bookSnapshot(botId: string): Promise<{ rows: MemoryRow[]; revision: number }> {
  return db.transaction(async (transaction) => ({
    rows: await transaction.select().from(botMemories)
      .where(and(eq(botMemories.botId, botId), eq(botMemories.status, "active")))
      .orderBy(desc(botMemories.updatedAt), desc(botMemories.no)),
    revision: await revisionOf(transaction, botId),
  }), { behavior: "deferred" });
}

/** 整本注入给 Bot 的那一刻：记下哪一轮（回合凭证）看到的是哪一版（memory-prompt.ts 调，同一笔读出本子和版本）。 */
export async function markSeen(botId: string, turnToken: string, revision: number): Promise<void> {
  await db.insert(botMemorySeen).values({ botId, revision, turnToken })
    .onConflictDoUpdate({ target: botMemorySeen.botId, set: { revision, turnToken } });
}

/**
 * Bot 这一轮看到整本之后，这一条有没有被别人动过：Bot 自己这一轮做的不算（它知道），用户、整理、撤销、Bot 别的回合
 * 做的都算。没有这一轮（`turnToken`）的注入记录（不知道它看到的是哪一版）就当动过。
 */
export async function changedSinceSeen(
  reader: Transaction, botId: string, memoryId: string, turn: BotMemorySource | null, turnToken: string | null,
): Promise<boolean> {
  const [row] = await reader.select().from(botMemorySeen).where(eq(botMemorySeen.botId, botId));
  const seen = row && turnToken && row.turnToken === turnToken ? row : null;
  const [other] = await reader.select({ id: botMemoryChanges.id }).from(botMemoryChanges).where(and(
    eq(botMemoryChanges.botId, botId),
    seen ? sql`rowid > ${seen.revision}` : undefined,
    sql`EXISTS (SELECT 1 FROM json_each(${botMemoryChanges.entries}) WHERE json_extract(json_each.value, '$.memoryId') = ${memoryId})`,
    turn
      ? sql`NOT (${botMemoryChanges.actor} = 'bot' AND ${botMemoryChanges.sourceSessionId} IS ${turn.sessionId} AND ${botMemoryChanges.sourceTurnStartedAt} IS ${turn.turnStartedAt})`
      : undefined,
  )).limit(1);
  return !!other;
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
  return {
    id: row.id, no: row.no, text: row.text, status: row.status, source: sourceOf(row), version: row.head,
    createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
}

function changeView(row: ChangeRow, effective: boolean): BotMemoryChangeView {
  return {
    id: row.id, op: row.op, actor: row.actor, at: row.at, source: sourceOf(row), reason: row.reason,
    entries: row.entries.map(({ memoryId, no, before, after }) => ({ memoryId, no, before, after })), undoOf: row.undoOf, undoneBy: row.undoneBy, effective,
  };
}

/**
 * 这个 Bot 的每次改动现在算不算数：没被撤销，或者撤销它的那一次自己又不算数了（被再撤回来）。
 * 撤销的撤销只给中间那次记 undoneBy，最早那次的 undoneBy 一直留着 —— 只看自己那一位会把恢复回来的改动永远漏掉。
 * 每次改动至多被撤一次（commit 守着），所以顺着 undoneBy 走是一条直链，链长的奇偶就是答案。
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

// 最近一次整理的结果（memory-tidy.ts 记，整本里带出去）。只在进程里：重启后没整理过就是 null。
const lastTidy = new Map<string, BotMemoryTidyResult>();
export const recordTidy = (botId: string, result: BotMemoryTidyResult) => { lastTidy.set(botId, result); };
const lastTidyOf = (botId: string) => lastTidy.get(botId) ?? null;
const forgetTidy = (botId: string) => { lastTidy.delete(botId); };

// ── 读 ───────────────────────────────────────────────────────────────────────

/** 在用的那几条，最近改过的在前。 */
export async function activeMemories(botId: string): Promise<MemoryRow[]> {
  return db.select().from(botMemories)
    .where(and(eq(botMemories.botId, botId), eq(botMemories.status, "active")))
    .orderBy(desc(botMemories.updatedAt), desc(botMemories.no));
}

export async function memoryBook(botId: string): Promise<BotMemoryBook> {
  const items = (await activeMemories(botId)).map(memoryView);
  return { items, count: items.length, limit: BOT_MEMORY_LIMIT, lastTidy: lastTidyOf(botId) };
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

/** 手动改、删带的「我看到的是哪一版」：没带就拒，跟现在不是同一版就拒并带回最新的。 */
function seenVersion(row: MemoryRow, version: unknown): void {
  if (typeof version !== "string" || !version) throw new BotMemoryError("要带上看到的那一版（version）");
  if (row.head !== version) throw movedOn(row, `这条在你看到之后被改过，现在是「${row.text}」`);
}

export async function userEditMemory(bot: BotRow, memoryId: string, value: unknown, version: unknown): Promise<BotMemoryChangeView> {
  const text = checkedText(value);
  return commit(bot, { op: "edit", actor: "user", source: null }, (rows) => {
    const row = liveRow(rows, (candidate) => candidate.id === memoryId, "这条");
    seenVersion(row, version);
    if (row.text === text) throw new BotMemoryError("跟原来一样，没有要改的");
    return [{ memoryId: row.id, text, status: "active" }];
  });
}

export async function userDeleteMemory(bot: BotRow, memoryId: string, version: unknown): Promise<BotMemoryChangeView> {
  return commit(bot, { op: "delete", actor: "user", source: null }, (rows) => {
    const row = liveRow(rows, (candidate) => candidate.id === memoryId, "这条");
    seenVersion(row, version);
    return [{ memoryId: row.id, text: row.text, status: "archived" }];
  });
}

/**
 * 撤销一次改动。只能撤每条链的最后一次：被撤过的那次已经有了下文，要再变回去就撤那条下文。
 * 撤的是一次真改动 → 每条记忆的 head 得还是它，倒回改之前（正文、状态、来源、head 一起）；
 * 撤的是一次撤销 → 每条记忆的 head 得还是那次真改动之前的样子，重新做回那次真改动。
 */
export async function undoMemoryChange(bot: BotRow, changeId: string): Promise<BotMemoryChangeView> {
  return commit(bot, { op: "undo", actor: "user", source: null, undoOf: changeId, turn: await rootTurnOf(bot.id, changeId) }, async (rows, transaction) => {
    const chain = await undoChain(transaction, bot.id, changeId);
    const target = chain[0];
    if (!target) throw new BotMemoryError("没有这次改动", 404);
    if (target.undoneBy) throw new BotMemoryError("这次改动已经撤销过了：要再变回去，撤销最后那一次撤销", 409);
    const root = chain[chain.length - 1]!;
    // 链长是奇数（撤的就是那次真改动，或撤销的撤销的…）= 那次真改动现在算数，这一下把它撤掉。
    const retract = chain.length % 2 === 1;
    const byId = new Map(rows.map((row) => [row.id, row] as const));
    return root.entries.map((entry) => {
      const row = byId.get(entry.memoryId);
      // 版本关系在升级时没能重建（bot-memory-heads.ts）：不知道之后有没有人动过，不能越过去倒回。
      if (entry.prev === undefined || (row?.head?.startsWith(LEGACY_BROKEN) && row.head !== entry.prev)) {
        throw new BotMemoryError(`#${entry.no} 的改动记录在版本记录出现之前就对不上了，这一次不能撤销`, 409);
      }
      const prev = entry.prev;
      if (!row || row.head !== (retract ? root.id : prev)) {
        throw new BotMemoryError(`#${entry.no} 在这次之后又改过：先撤销后面那次`, 409);
      }
      if (retract) {
        return entry.before
          ? { memoryId: row.id, text: entry.before.text, status: entry.before.status, source: entry.before.source ?? null, head: prev }
          : { memoryId: row.id, text: row.text, status: "retracted" as const, head: prev };
      }
      return entry.after
        ? { memoryId: row.id, text: entry.after.text, status: entry.after.status, source: entry.after.source ?? null, head: root.id }
        : { memoryId: row.id, text: row.text, status: "retracted" as const, head: root.id };
    });
  });
}

/** 从 `changeId` 顺着 undoOf 往回走到那次真改动：[changeId 那次, …, 真改动]。 */
async function undoChain(reader: Transaction | typeof db, botId: string, changeId: string): Promise<ChangeRow[]> {
  const chain: ChangeRow[] = [];
  let cursor: string | null = changeId;
  for (let hops = 0; cursor && hops < 1000; hops += 1) {
    const [row] = await reader.select().from(botMemoryChanges).where(and(eq(botMemoryChanges.id, cursor), eq(botMemoryChanges.botId, botId)));
    if (!row) return [];
    chain.push(row);
    if (row.op !== "undo") return chain;
    cursor = row.undoOf;
  }
  return [];
}

/** 顺着撤销链找到最早那次真改动，它的来源回合就是这次撤销影响到的那一行「记住了 N 条」。 */
async function rootTurnOf(botId: string, changeId: string): Promise<{ sessionId: string; turnStartedAt: string } | null> {
  const root = (await undoChain(db, botId, changeId)).at(-1);
  return root ? turnOf(sourceOf(root)) : null;
}

/**
 * 删 Bot 的那一行连同记忆和历史，同一笔写事务：跟 commit 在同一把写锁下串行，删之前进来、还在等模型的写入
 * 落库时看到 Bot 已经不在就拒，不会在删完以后再插回孤儿行。
 */
export async function deleteBotWithMemory(botId: string): Promise<void> {
  await db.transaction(async (transaction) => {
    await transaction.delete(botMemories).where(eq(botMemories.botId, botId));
    await transaction.delete(botMemoryChanges).where(eq(botMemoryChanges.botId, botId));
    await transaction.delete(botMemorySeen).where(eq(botMemorySeen.botId, botId));
    await transaction.delete(bots).where(eq(bots.id, botId));
  }, { behavior: "immediate" });
  forgetTidy(botId);
}
