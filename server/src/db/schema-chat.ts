// 任务侧聊（旁路对话）的几张表。项目群聊和 Navi 助手曾经也住在这里，已由 Bot 取代（docs/bots.md §9），
// 它们的房间和数据随升级删掉（ensureChatSchema 末尾）。
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { Client } from "./node-sqlite-client.js";

export const chatRooms = sqliteTable("chat_rooms", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull(),
  ownerUserId: text("owner_user_id"),
  name: text("name").notNull(),
  members: text("members").notNull(),
  parentTaskId: text("parent_task_id").notNull(),
  createdAt: text("created_at").notNull(),
}, (table) => [index("chat_rooms_project").on(table.projectId), index("chat_rooms_parent").on(table.parentTaskId)]);

export const chatMessages = sqliteTable("chat_messages", {
  id: text("id").primaryKey(),
  roomId: text("room_id").notNull(),
  role: text("role").notNull(),
  memberId: text("member_id"),
  author: text("author").notNull(),
  body: text("body").notNull().default(""),
  modelReply: text("model_reply"),
  status: text("status").notNull().default("done"),
  context: text("context"),
  forwardMessageId: text("forward_message_id"),
  forwardError: text("forward_error"),
  // 这一轮的降级附注（消息太长、本轮没带主会话快照原文，context.ts prepare）。一取得就落到
  // 这一列：不能只活在 reply() 的闭包里——进程崩溃/重启后 stop()/recover() 的固定文案覆盖
  // 要靠它把附注拼回正文（service.ts）。
  notice: text("notice"),
  // 这一条回复的执行过程（ChatTraceEvent[] 的 JSON）。边跑边写：页面每秒拉一次房间
  // 快照，写进列它就流出来了；跑完、被停、进程崩掉重启之后这份记录仍在原地——这是
  // 它落列而不是只攒在内存里的理由。
  trace: text("trace"),
  // 智能体回复回应的是哪一条用户消息（同一事务里插入的那条）。
  replyTo: text("reply_to"),
  createdAt: text("created_at").notNull(),
}, (table) => [index("chat_messages_room").on(table.roomId, table.createdAt)]);

export const chatContextEntries = sqliteTable("chat_context_entries", {
  sequence: integer("sequence").primaryKey({ autoIncrement: true }),
  roomId: text("room_id").notNull(),
  messageId: text("message_id").notNull().unique(),
  content: text("content").notNull(),
  tokens: integer("tokens").notNull(),
}, (table) => [index("chat_context_entries_room").on(table.roomId, table.sequence)]);

export const chatSummaries = sqliteTable("chat_summaries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  roomId: text("room_id").notNull(),
  throughSequence: integer("through_sequence").notNull(),
  body: text("body").notNull(),
  tokens: integer("tokens").notNull(),
  createdAt: text("created_at").notNull(),
}, (table) => [index("chat_summaries_room").on(table.roomId, table.throughSequence)]);

export const chatContextStates = sqliteTable("chat_context_states", {
  roomId: text("room_id").primaryKey(),
  status: text("status").notNull().default("idle"),
  error: text("error"),
  failedAt: text("failed_at"),
  updatedAt: text("updated_at").notNull(),
});


export async function ensureChatSchema(client: Pick<Client, "executeMultiple" | "execute">) {
  await client.executeMultiple(`
    CREATE TABLE IF NOT EXISTS chat_rooms (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, owner_user_id TEXT,
      name TEXT NOT NULL, members TEXT NOT NULL, parent_task_id TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chat_rooms_project ON chat_rooms(project_id);
    CREATE TABLE IF NOT EXISTS chat_messages (
      id TEXT PRIMARY KEY, room_id TEXT NOT NULL, role TEXT NOT NULL, member_id TEXT,
      author TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', model_reply TEXT,
      status TEXT NOT NULL DEFAULT 'done', context TEXT, notice TEXT, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chat_messages_room ON chat_messages(room_id, created_at);
    CREATE TABLE IF NOT EXISTS chat_context_entries (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT NOT NULL,
      message_id TEXT NOT NULL UNIQUE, content TEXT NOT NULL, tokens INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chat_context_entries_room ON chat_context_entries(room_id, sequence);
    CREATE TABLE IF NOT EXISTS chat_summaries (
      id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT NOT NULL, through_sequence INTEGER NOT NULL,
      body TEXT NOT NULL, tokens INTEGER NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chat_summaries_room ON chat_summaries(room_id, through_sequence);
    CREATE TABLE IF NOT EXISTS chat_context_states (
      room_id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'idle', error TEXT, failed_at TEXT, updated_at TEXT NOT NULL
    );
  `);
  const columnsOf = async (table: string) => (await client.execute(`PRAGMA table_info(${table})`)).rows.map((column) => String(column.name));
  // 有侧聊之前的老库：那时的房间全是群聊，补上列之后照样按「没有主任务」删（retireChatAndAssistant）。
  if (!(await columnsOf("chat_rooms")).includes("parent_task_id")) {
    await client.execute("ALTER TABLE chat_rooms ADD COLUMN parent_task_id TEXT");
  }
  await client.execute("CREATE INDEX IF NOT EXISTS chat_rooms_parent ON chat_rooms(parent_task_id)");
  const messageColumns = await columnsOf("chat_messages");
  for (const [column, ddl] of [
    ["forward_message_id", "ALTER TABLE chat_messages ADD COLUMN forward_message_id TEXT"],
    ["forward_error", "ALTER TABLE chat_messages ADD COLUMN forward_error TEXT"],
    ["model_reply", "ALTER TABLE chat_messages ADD COLUMN model_reply TEXT"],
    ["notice", "ALTER TABLE chat_messages ADD COLUMN notice TEXT"],
    ["trace", "ALTER TABLE chat_messages ADD COLUMN trace TEXT"],
    ["reply_to", "ALTER TABLE chat_messages ADD COLUMN reply_to TEXT"],
  ] as const) {
    if (!messageColumns.includes(column)) await client.execute(ddl);
  }
  await client.execute("UPDATE chat_messages SET model_reply=body WHERE role='agent' AND status='done' AND model_reply IS NULL");
  if (!(await columnsOf("chat_context_states")).includes("failed_at")) {
    await client.execute("ALTER TABLE chat_context_states ADD COLUMN failed_at TEXT");
  }
  await client.execute("UPDATE chat_context_states SET failed_at=updated_at WHERE status='failed' AND failed_at IS NULL");
  // 触发器每次重建：旧版本的那一份还连带清着已经删掉的 chat_context_resets。
  await client.executeMultiple(`
    DROP TRIGGER IF EXISTS chat_room_contents_deleted;
    CREATE TRIGGER chat_room_contents_deleted AFTER DELETE ON chat_rooms BEGIN
      DELETE FROM chat_messages WHERE room_id = OLD.id;
      DELETE FROM chat_context_entries WHERE room_id = OLD.id;
      DELETE FROM chat_summaries WHERE room_id = OLD.id;
      DELETE FROM chat_context_states WHERE room_id = OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS task_side_chats_deleted AFTER DELETE ON tasks BEGIN
      DELETE FROM chat_rooms WHERE parent_task_id = OLD.id;
      DELETE FROM scheduled_messages WHERE task_id = OLD.id;
    END;
  `);
  await retireChatAndAssistant(client);
}

/**
 * 项目群聊和 Navi 助手由 Bot 取代（docs/bots.md §9）：它们的房间连同消息、上下文、摘要随升级删掉。只属于它们的列和表
 * （kind、点名、派出的任务、助手结果、清空点）在 db/migrations.ts 的 RETIRED_COLUMNS / RETIRED_TABLES 里退役。
 *
 * 按「没有主任务」认，不按 kind：侧聊建的时候一定挂着主任务，群聊和助手的这一列一直是 NULL。kind 列要是没删成
 * （老 SQLite 不支持 DROP COLUMN），之后新建的侧聊会被它默认成 'chat'，按 kind 删就会误删侧聊。幂等：退过的库上
 * 一行都删不到，后面的收尾也就不跑。
 */
async function retireChatAndAssistant(client: Pick<Client, "executeMultiple" | "execute">) {
  const retired = await client.execute("DELETE FROM chat_rooms WHERE parent_task_id IS NULL");
  if (!retired.rowsAffected) return;
  // 触发器是后来才有的，更早的库删房间不会连带：退役这一次把没了房间的内容一起收掉。
  await client.executeMultiple(`
    DELETE FROM chat_messages WHERE room_id NOT IN (SELECT id FROM chat_rooms);
    DELETE FROM chat_context_entries WHERE room_id NOT IN (SELECT id FROM chat_rooms);
    DELETE FROM chat_summaries WHERE room_id NOT IN (SELECT id FROM chat_rooms);
    DELETE FROM chat_context_states WHERE room_id NOT IN (SELECT id FROM chat_rooms);
  `);
}
