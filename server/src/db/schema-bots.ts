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
  /** 对话里那条分隔线还没写上（磁盘、权限）：上下文接口照实报，下一轮起跑前补写（bot/context-compact.ts）。 */
  markerPending: integer("marker_pending", { mode: "boolean" }).notNull().default(false),
});

/**
 * 每条会话行的 CLI 上下文里有什么：哪一版「人设 + 记忆」（standingHash）、从什么时候起是一条新 CLI 会话（seededAt）、
 * 对话交到了哪（coveredSeq）。续上旧会话时：指纹变了就把新版附在这一轮消息前面；别的会话行有回合序号大过
 * coveredSeq，这条会话就缺了那一段，改成重建（bot/context-turn.ts）；seededAt 之后跑了几轮是瘦身的判据。
 *
 * 进度和代次一律用回合序号（`bot_context_turns`），不用时刻：回执可能迟到、乱序，墙钟会回拨，跨会话行的时刻
 * 也不保证单调。这几样都在拼输入那一刻定下，随输入确认送达才落库（bot/turn.ts）。
 */
export const botContextSeeds = sqliteTable("bot_context_seeds", {
  sessionId: text("session_id").primaryKey(),
  botId: text("bot_id").notNull(),
  standingHash: text("standing_hash").notNull(),
  seededAt: text("seeded_at").notNull(),
  /** 这条 CLI 会话收下的对话截至哪个回合序号：不大于它的回合说过的话它都有了。 */
  coveredSeq: integer("covered_seq").notNull(),
  /** 落库的这份来自哪个回合序号拼的输入：更早拼装的回执后到直接作废。 */
  frameSeq: integer("frame_seq").notNull(),
});

/**
 * 每条会话行最近一次被交了输入的回合序号（同一个 Bot 内严格递增，拼输入时分配，回合锁占着所以不会撞）。
 * 分配在送出之前：送没送到都算它说过话 —— 多算只会让别的会话行多重建一次，少算会让它按过时的对话回答。
 * 升级前就有回合、这里没有记录的会话行按序号 0 算（它们都早于升级后的任何一轮）。
 */
export const botContextTurns = sqliteTable("bot_context_turns", {
  sessionId: text("session_id").primaryKey(),
  botId: text("bot_id").notNull(),
  seq: integer("seq").notNull(),
});

export async function ensureBotsSchema(client: Client): Promise<void> {
  // 种子表的前几版拿时刻记进度（回执到达的时刻、拼装的时刻），证明不了交到了哪：整表作废重建。种子只是派生的
  // 缓存，没了的会话行下一轮有别人说过话就重建、设定补一份新版，不丢任何对话。可重复执行。
  const seedColumns = (await client.execute("PRAGMA table_info(bot_context_seeds);")).rows
    .map((row) => String((row as Record<string, unknown>).name));
  if (seedColumns.length && !seedColumns.includes("frame_seq")) await client.executeMultiple("DROP TABLE bot_context_seeds;");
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
      summary TEXT, through_at TEXT NOT NULL, folded INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
      marker_pending INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS bot_context_cuts_bot ON bot_context_cuts(bot_id, created_at);
    CREATE TABLE IF NOT EXISTS bot_context_seeds (
      session_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, standing_hash TEXT NOT NULL, seeded_at TEXT NOT NULL,
      covered_seq INTEGER NOT NULL, frame_seq INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS bot_context_turns (session_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, seq INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS bot_context_turns_bot ON bot_context_turns(bot_id);
  `);
  // 切口表头一版没有 marker_pending：补上，老切口当作分隔线已写上。
  const cutColumns = (await client.execute("PRAGMA table_info(bot_context_cuts);")).rows
    .map((row) => String((row as Record<string, unknown>).name));
  if (!cutColumns.includes("marker_pending")) {
    await client.executeMultiple("ALTER TABLE bot_context_cuts ADD COLUMN marker_pending INTEGER NOT NULL DEFAULT 0;");
  }
}
