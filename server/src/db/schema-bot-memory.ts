// Bot 的记忆（docs/bots.md §3）。两张表都在库里、不在 Bot 的家目录里：Bot 的沙箱只能写家目录
// （executors/write-confine.ts），HTTP 这一层它只能走「记住」那一个入口（bot/gate.ts），所以历史它改不到。
//
//  · bot_memories：一条一行。删掉不删行，改成 archived（归档，可撤销回来）；新增被撤销改成 retracted。
//    `no` 是本 Bot 内的短编号，Bot 的工具和注入上下文都按 #no 指代，不让它抄 12 位的 id。
//    `head` = 这条现在的样子是哪次改动写成的（撤销会把它倒回上一次）；撤销靠它认「之后有没有人动过」。
//  · bot_memory_changes：每次改动一行（新增 / 改写 / 删除 / 合并 / 撤销），entries 记每条记忆改动前后的
//    样子和改之前的 head（`prev`），撤销就是按它倒回去。来源四列 = 引起这次改动的那句对话（会话、回合、那条记录的号、原话摘录）。
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { BotMemoryActor, BotMemoryOp, BotMemoryState, BotMemoryStatus } from "@navi/shared/bot-memory";
import type { Client } from "./node-sqlite-client.js";
import { addMemoryHeads } from "./bot-memory-heads.js";

export const botMemories = sqliteTable("bot_memories", {
  id: text("id").primaryKey(),
  botId: text("bot_id").notNull(),
  no: integer("no").notNull(),
  text: text("text").notNull(),
  status: text("status").$type<BotMemoryStatus>().notNull(),
  sourceSessionId: text("source_session_id"),
  sourceTurnStartedAt: text("source_turn_started_at"),
  sourceSeq: integer("source_seq"),
  sourceQuote: text("source_quote"),
  head: text("head"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/** `prev` = 这次改之前那条的 head；撤销这次就把 head 倒回它。 */
export type BotMemoryEntry = { memoryId: string; no: number; before: BotMemoryState; after: BotMemoryState; prev?: string | null };

export const botMemoryChanges = sqliteTable("bot_memory_changes", {
  id: text("id").primaryKey(),
  botId: text("bot_id").notNull(),
  op: text("op").$type<BotMemoryOp>().notNull(),
  actor: text("actor").$type<BotMemoryActor>().notNull(),
  at: text("at").notNull(),
  sourceSessionId: text("source_session_id"),
  sourceTurnStartedAt: text("source_turn_started_at"),
  sourceSeq: integer("source_seq"),
  sourceQuote: text("source_quote"),
  reason: text("reason"),
  entries: text("entries", { mode: "json" }).$type<BotMemoryEntry[]>().notNull(),
  undoOf: text("undo_of"),
  undoneBy: text("undone_by"),
});

// Bot 最近一次被注入整本时，本子是哪一版（bot_memory_changes 的 rowid），以及是哪一轮（回合凭证）看到的。Bot 改、删时
// 据此认「它看到之后有没有别人动过这条」（bot/memory-remember.ts）；凭证对不上 = 不是这一轮看到的，不能借来用。
// 每个 Bot 一行，每轮注入时覆盖。
export const botMemorySeen = sqliteTable("bot_memory_seen", {
  botId: text("bot_id").primaryKey(),
  revision: integer("revision").notNull(),
  turnToken: text("turn_token"),
});

export async function ensureBotMemorySchema(client: Client): Promise<void> {
  await client.executeMultiple(`
    CREATE TABLE IF NOT EXISTS bot_memories (
      id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, no INTEGER NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL,
      source_session_id TEXT, source_turn_started_at TEXT, source_seq INTEGER, source_quote TEXT, head TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS bot_memories_no ON bot_memories(bot_id, no);
    CREATE TABLE IF NOT EXISTS bot_memory_changes (
      id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, op TEXT NOT NULL, actor TEXT NOT NULL, at TEXT NOT NULL,
      source_session_id TEXT, source_turn_started_at TEXT, source_seq INTEGER, source_quote TEXT,
      reason TEXT, entries TEXT NOT NULL, undo_of TEXT, undone_by TEXT
    );
    CREATE INDEX IF NOT EXISTS bot_memory_changes_bot ON bot_memory_changes(bot_id, at);
    CREATE TABLE IF NOT EXISTS bot_memory_seen (bot_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, turn_token TEXT);
  `);
  try {
    await client.execute("ALTER TABLE bot_memory_seen ADD COLUMN turn_token TEXT");
  } catch {
    /* column already exists */
  }
  // head 出现之前建的表：加列并按历史重建版本关系（bot-memory-heads.ts），同一笔事务。
  await addMemoryHeads(client);
}
