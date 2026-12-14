// Bot（docs/bots.md）。一个 Bot = 这一行 + 一个隐藏项目（projects.bot_id 指回来，仓库路径 = 家目录，
// 非 git、不开 worktree）+ 那个项目里唯一一条长期任务（它的对话）。
//
// 哪些设置**不**存在这一行上：Bot 自身用哪个执行器 / 模型 / 智能水平、派活默认交给谁，都是那条对话
// 任务自己的列（tasks.agent_type / executor_id / model / reasoning_effort / dispatch_target）——
// 会话、回合、续跑认的就是那几列，这里再存一份就成了两个真源，切执行器时总有一边落后。
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { BotAvatar, BotContextCutKind, BotContextTrigger } from "@navi/shared/bot";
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
  projectId: text("project_id").notNull(),
  taskId: text("task_id").notNull(),
  homeDir: text("home_dir").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/**
 * 对话上下文的切口（bot/context-*.ts）：压缩 = 较早对话折进摘要，清空 = 从零开始。只有**成功**的才落一行，
 * 失败不改任何东西。完整记录（会话 .md）一个字都不动，切口只决定模型之后看到什么：最新那一行之后的原话 +
 * 它带的摘要（清空那种没有摘要）。
 */
export const botContextCuts = sqliteTable("bot_context_cuts", {
  id: text("id").primaryKey(),
  botId: text("bot_id").notNull(),
  kind: text("kind").$type<BotContextCutKind>().notNull(),
  trigger: text("trigger").$type<BotContextTrigger>().notNull(),
  /** 手动压缩附的那句重点。 */
  focus: text("focus"),
  /** 压缩后的摘要（固定栏目）；清空恒 null。 */
  summary: text("summary"),
  /** 记录里到这一刻（含）为止的话都已折进摘要 / 清掉；之后的是「最近原话」。 */
  throughAt: text("through_at").notNull(),
  /** 这一刀折进摘要的记录段数（清空 = 清掉的段数）。 */
  folded: integer("folded").notNull().default(0),
  createdAt: text("created_at").notNull(),
});

/**
 * 每条会话行的 CLI 上下文里有什么：哪一版「人设 + 记忆」（standingHash）、从什么时候起是一条新 CLI 会话（seededAt）、
 * 对话交到了哪（coveredAt）。续上旧会话时：指纹变了就把新版附在这一轮消息前面；别的会话行（换过执行器）有回合
 * 起在 coveredAt 之后，这条会话就缺了那一段，改成重建；seededAt 之后跑了几轮是瘦身的判据（bot/context-turn.ts）。
 * 这几样都是拼输入那一刻定下的、随输入确认送达才落库（bot/turn.ts）；回执可能迟到、乱序，按 frameAt 只认更新的那一份。
 */
export const botContextSeeds = sqliteTable("bot_context_seeds", {
  sessionId: text("session_id").primaryKey(),
  botId: text("bot_id").notNull(),
  standingHash: text("standing_hash").notNull(),
  seededAt: text("seeded_at").notNull(),
  /**
   * 对话游标：它最近收下的那份输入拼装时，整条对话（各条会话行）最晚一个回合的起点。不晚于它的回合说过的话它都有了。
   * 空串 = 说不清（升级前的老种子），有别人说过话就一律重建。
   */
  coveredAt: text("covered_at").notNull().default(""),
  /** 落库的这份种子来自哪一刻拼装的输入：迟到的旧回执不能盖掉更新的一份。 */
  frameAt: text("frame_at").notNull().default(""),
});

export async function ensureBotsSchema(client: Client): Promise<void> {
  await client.executeMultiple(`
    CREATE TABLE IF NOT EXISTS bots (
      id TEXT PRIMARY KEY, owner_user_id TEXT, name TEXT NOT NULL, avatar TEXT NOT NULL,
      persona TEXT NOT NULL DEFAULT '', visible_project_ids TEXT,
      paused INTEGER NOT NULL DEFAULT 0, project_id TEXT NOT NULL, task_id TEXT NOT NULL,
      home_dir TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS bots_owner ON bots(owner_user_id);
    CREATE UNIQUE INDEX IF NOT EXISTS bots_project ON bots(project_id);
    CREATE UNIQUE INDEX IF NOT EXISTS bots_task ON bots(task_id);
    CREATE TABLE IF NOT EXISTS bot_context_cuts (
      id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, kind TEXT NOT NULL, trigger TEXT NOT NULL, focus TEXT,
      summary TEXT, through_at TEXT NOT NULL, folded INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS bot_context_cuts_bot ON bot_context_cuts(bot_id, created_at);
    CREATE TABLE IF NOT EXISTS bot_context_seeds (
      session_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, standing_hash TEXT NOT NULL, seeded_at TEXT NOT NULL,
      covered_at TEXT NOT NULL DEFAULT '', frame_at TEXT NOT NULL DEFAULT ''
    );
  `);
  // 种子表头一版只有前四列：先问再补（可重复执行）。老种子补成空串 —— 证明不了交到了哪，宁可下一轮重建一次。
  const columns = (await client.execute("PRAGMA table_info(bot_context_seeds);")).rows
    .map((row) => String((row as Record<string, unknown>).name));
  for (const column of ["covered_at", "frame_at"]) {
    if (!columns.includes(column)) await client.executeMultiple(`ALTER TABLE bot_context_seeds ADD COLUMN ${column} TEXT NOT NULL DEFAULT '';`);
  }
}
