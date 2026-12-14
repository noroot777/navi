// Bot（docs/bots.md）。一个 Bot = 这一行 + 一个隐藏项目（projects.bot_id 指回来，仓库路径 = 家目录，
// 非 git、不开 worktree）+ 那个项目里唯一一条长期任务（它的对话）。
//
// 哪些设置**不**存在这一行上：Bot 自身用哪个执行器 / 模型 / 智能水平、派活默认交给谁，都是那条对话
// 任务自己的列（tasks.agent_type / executor_id / model / reasoning_effort / dispatch_target）——
// 会话、回合、续跑认的就是那几列，这里再存一份就成了两个真源，切执行器时总有一边落后。
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { BotAvatar, BotLedgerKind } from "@navi/shared/bot";
import type { DispatchRunTarget } from "@navi/shared/dispatch-target";
import type { Client } from "./node-sqlite-client.js";

export const bots = sqliteTable("bots", {
  id: text("id").primaryKey(),
  /** 主人。自用模式恒 null（同 projects.owner_user_id 的口径）。多人模式下 Bot 私有，只有主人看得见。 */
  ownerUserId: text("owner_user_id"),
  name: text("name").notNull(),
  avatar: text("avatar", { mode: "json" }).$type<BotAvatar>().notNull(),
  persona: text("persona").notNull().default(""),
  /** 可见项目：null = 全部可见项目（默认，之后新建的也算）；数组 = 只这些。都以主人的可见集为上限。 */
  visibleProjectIds: text("visible_project_ids", { mode: "json" }).$type<string[] | null>(),
  /** 暂停：停定时和自动唤醒，对话照常。 */
  paused: integer("paused", { mode: "boolean" }).notNull().default(false),
  /**
   * 这一轮派出去的活交给谁：用户这句话里 @ 的执行器（docs/bots.md §2）。每一轮起跑时由 orchestrator 写下
   * （用户的话带 @ 就是它，没带、或这一轮是系统唤醒就是 null），派活时按「它 > 派活默认 > 项目默认」取（bot/dispatch.ts）。
   */
  turnDispatchTarget: text("turn_dispatch_target", { mode: "json" }).$type<DispatchRunTarget | null>(),
  projectId: text("project_id").notNull(),
  taskId: text("task_id").notNull(),
  homeDir: text("home_dir").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

// Bot 的账本（docs/bots.md §6）：Navi 按事件自动记（bot/ledger.ts），模型写不进来。删 Bot 时一起删。
export const botLedger = sqliteTable("bot_ledger", {
  id: text("id").primaryKey(),
  botId: text("bot_id").notNull(),
  kind: text("kind").$type<BotLedgerKind>().notNull(),
  /** 本机时区的日期，按天查认它（记的那一刻算好，不随之后改时区漂移）。 */
  day: text("day").notNull(),
  at: text("at").notNull(),
  taskId: text("task_id"),
  projectId: text("project_id"),
  summary: text("summary").notNull(),
});

// 叫醒 Bot 的回报，一件一行（bot/wake.ts）。同一批还没送出去的挂在同一条待发送消息上（message_id）：送的那一刻按 Bot
// 当时还看得见哪些项目重新拼正文，看不见了的那几件不送（收回可见项目之前排下的也一样）。
export const botWakeItems = sqliteTable("bot_wake_items", {
  id: text("id").primaryKey(),
  messageId: text("message_id").notNull(),
  botId: text("bot_id").notNull(),
  taskId: text("task_id").notNull(),
  projectId: text("project_id").notNull(),
  kind: text("kind").notNull(),
  line: text("line").notNull(),
  createdAt: text("created_at").notNull(),
});

export async function ensureBotsSchema(client: Client): Promise<void> {
  await client.executeMultiple(`
    CREATE TABLE IF NOT EXISTS bots (
      id TEXT PRIMARY KEY, owner_user_id TEXT, name TEXT NOT NULL, avatar TEXT NOT NULL,
      persona TEXT NOT NULL DEFAULT '', visible_project_ids TEXT,
      paused INTEGER NOT NULL DEFAULT 0, turn_dispatch_target TEXT, project_id TEXT NOT NULL, task_id TEXT NOT NULL,
      home_dir TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS bots_owner ON bots(owner_user_id);
    CREATE UNIQUE INDEX IF NOT EXISTS bots_project ON bots(project_id);
    CREATE UNIQUE INDEX IF NOT EXISTS bots_task ON bots(task_id);
    CREATE TABLE IF NOT EXISTS bot_ledger (
      id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, kind TEXT NOT NULL, day TEXT NOT NULL, at TEXT NOT NULL,
      task_id TEXT, project_id TEXT, summary TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS bot_ledger_day ON bot_ledger(bot_id, day, at);
    -- 失败重派同一任务最多一次（bot/gate.ts 先占这一行再放行）：靠唯一索引，并发的两次只有一次占得到。
    CREATE UNIQUE INDEX IF NOT EXISTS bot_ledger_retry_once ON bot_ledger(task_id) WHERE kind = 'retried';
    CREATE TABLE IF NOT EXISTS bot_wake_items (
      id TEXT PRIMARY KEY, message_id TEXT NOT NULL, bot_id TEXT NOT NULL, task_id TEXT NOT NULL,
      project_id TEXT NOT NULL, kind TEXT NOT NULL, line TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS bot_wake_items_message ON bot_wake_items(message_id, created_at);
  `);
  // 这一列晚于 bots 表本身（同一分支的早先提交建的库里没有它）。
  await client.execute("ALTER TABLE bots ADD COLUMN turn_dispatch_target TEXT").catch((error: unknown) => {
    if (!/duplicate column/i.test(String(error))) throw error;
  });
}
