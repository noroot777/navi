// Bot（docs/bots.md）。一个 Bot = 这一行 + 一个隐藏项目（projects.bot_id 指回来，仓库路径 = 家目录，
// 非 git、不开 worktree）+ 那个项目里唯一一条长期任务（它的对话）。
//
// 哪些设置**不**存在这一行上：Bot 自身用哪个执行器 / 模型 / 智能水平、派活默认交给谁，都是那条对话
// 任务自己的列（tasks.agent_type / executor_id / model / reasoning_effort / dispatch_target）——
// 会话、回合、续跑认的就是那几列，这里再存一份就成了两个真源，切执行器时总有一边落后。
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { BOT_WAKE_ORIGIN, BOT_WAKE_PLACEHOLDER, type BotAvatar, type BotContextCutKind, type BotContextTrigger, type BotLedgerKind } from "@navi/shared/bot";
import { BOT_SCHEDULE_TASK_LABEL } from "@navi/shared/bot-schedule";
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

// 用户的每一句话派出去的活交给谁（docs/bots.md §2）：按那句话的方向身份（directionToken，Bot 每收到一句话就换一个）
// 各记一行，不是 Bot 上的一个全局值 —— 新的一句正插进正在跑的那一轮时，上一句引出的工具调用还可能在路上，它得取
// 上一句的；新的一句没送进去，撤掉的也只是它自己那一行（bot/turn-target.ts）。target = 这句话里 @ 的执行器，没 @ = null。
export const botTurnTargets = sqliteTable("bot_turn_targets", {
  directionToken: text("direction_token").primaryKey(),
  botId: text("bot_id").notNull(),
  target: text("target", { mode: "json" }).$type<DispatchRunTarget | null>(),
  createdAt: text("created_at").notNull(),
});

// 叫醒 Bot 的回报，一件一行（bot/wake.ts）。同一批还没送出去的挂在同一条待发送消息上（message_id），那条消息自己的
// 正文只是一句占位（BOT_WAKE_PLACEHOLDER）：送的那一刻按 Bot 这一轮看得见的项目展开，看不见了的那几件不送。
export const botWakeItems = sqliteTable("bot_wake_items", {
  id: text("id").primaryKey(),
  messageId: text("message_id").notNull(),
  botId: text("bot_id").notNull(),
  taskId: text("task_id").notNull(),
  projectId: text("project_id").notNull(),
  kind: text("kind").notNull(),
  /** 这件事自己的身份（系统通知账上那一样的 `种类:值`）：送的那一刻据此判它还是不是当前这件事（bot/wake.ts）。 */
  identity: text("identity").notNull().default(""),
  line: text("line").notNull(),
  createdAt: text("created_at").notNull(),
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

/**
 * 删掉的 Bot 留下的来源（docs/bots.md §7「派过的任务保留，来源灰显」）：派过的任务 dispatched_by 还指着那条已经删了的
 * 对话任务，单凭它分不出「派它的是个删了的 Bot」还是「派它的普通任务删了」。删 Bot 时按对话任务 id 记一行名字和头像，
 * 来源只读它来灰显（bot/source.ts），不再进 Bot。
 */
export const botTombstones = sqliteTable("bot_tombstones", {
  taskId: text("task_id").primaryKey(),
  botId: text("bot_id").notNull(),
  ownerUserId: text("owner_user_id"),
  name: text("name").notNull(),
  avatar: text("avatar", { mode: "json" }).$type<BotAvatar>().notNull(),
  deletedAt: text("deleted_at").notNull(),
});

/**
 * 「Bot 说完了」的系统通知判过哪几个回合（bot/notify.ts）：弹了的、判过不弹的都记一行，同一个回合只判一次；主人看过的也记在
 * 这里，还没判的看过了就不用再判。按回合的身份记，不按时刻记「处理到哪了」：时钟往回拨过，按时刻比就会漏。删 Bot 时一起删。
 */
export const botReplyNotices = sqliteTable("bot_reply_notices", {
  /** session_turns.id */
  turnId: text("turn_id").primaryKey(),
  /** Bot 的对话任务。 */
  taskId: text("task_id").notNull(),
  at: text("at").notNull(),
  /** 主人看过这一轮了：推出去的也不用再送。 */
  seen: integer("seen", { mode: "boolean" }).notNull().default(false),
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
    CREATE TABLE IF NOT EXISTS bot_ledger (
      id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, kind TEXT NOT NULL, day TEXT NOT NULL, at TEXT NOT NULL,
      task_id TEXT, project_id TEXT, summary TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS bot_ledger_day ON bot_ledger(bot_id, day, at);
    -- 失败重派同一任务最多一次（bot/gate.ts 先占这一行再放行）：靠唯一索引，并发的两次只有一次占得到。
    CREATE UNIQUE INDEX IF NOT EXISTS bot_ledger_retry_once ON bot_ledger(task_id) WHERE kind = 'retried';
    CREATE TABLE IF NOT EXISTS bot_turn_targets (
      direction_token TEXT PRIMARY KEY, bot_id TEXT NOT NULL, target TEXT, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS bot_turn_targets_bot ON bot_turn_targets(bot_id, created_at);
    CREATE TABLE IF NOT EXISTS bot_wake_items (
      id TEXT PRIMARY KEY, message_id TEXT NOT NULL, bot_id TEXT NOT NULL, task_id TEXT NOT NULL,
      project_id TEXT NOT NULL, kind TEXT NOT NULL, identity TEXT NOT NULL DEFAULT '', line TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS bot_wake_items_message ON bot_wake_items(message_id, created_at);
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
    CREATE TABLE IF NOT EXISTS bot_tombstones (
      task_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, owner_user_id TEXT, name TEXT NOT NULL, avatar TEXT NOT NULL,
      deleted_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS bot_reply_notices (turn_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, at TEXT NOT NULL, seen INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS bot_reply_notices_task ON bot_reply_notices(task_id);
  `);
  // 切口表头一版没有 marker_pending：补上，老切口当作分隔线已写上。
  const cutColumns = (await client.execute("PRAGMA table_info(bot_context_cuts);")).rows
    .map((row) => String((row as Record<string, unknown>).name));
  if (!cutColumns.includes("marker_pending")) {
    await client.executeMultiple("ALTER TABLE bot_context_cuts ADD COLUMN marker_pending INTEGER NOT NULL DEFAULT 0;");
  }
  // identity 晚于这张表本身（同一分支早先建的库里没有）；没有身份的老条目送的时候按过期处理。
  await client.execute("ALTER TABLE bot_wake_items ADD COLUMN identity TEXT NOT NULL DEFAULT ''").catch((error: unknown) => {
    if (!/duplicate column/i.test(String(error))) throw error;
  });
  await client.executeMultiple(LEDGER_TRIGGERS);
  // 早先的写法把回报原文直接存在消息正文里、也没有逐件的行：正文一律换成占位，还没送的那几条作废（拼不出
  // 「只含看得见的项目」的正文，宁可不送）。送过的不动 —— 那是已经进了对话的话。
  await client.execute({
    sql: "UPDATE scheduled_messages SET text = ? WHERE origin = ? AND status <> 'sent' AND text <> ?",
    args: [BOT_WAKE_PLACEHOLDER, BOT_WAKE_ORIGIN, BOT_WAKE_PLACEHOLDER],
  });
  await client.execute({
    sql: `UPDATE scheduled_messages SET status = 'canceled', delivering_since = NULL
      WHERE origin = ? AND status = 'pending' AND id NOT IN (SELECT message_id FROM bot_wake_items)`,
    args: [BOT_WAKE_ORIGIN],
  });
}

// 派出的任务完成、失败、提问、审查落定：**事情落库的那一笔里**由库自己记账（docs/bots.md §6）。不挂在叫醒 Bot 的那条
// 路上 —— 那条路只在「此刻还要人管」时才说话，用户先一步验收、归档、重跑了，提醒可以省，账不能省；也不挂在某一个
// 写状态的函数上：写 tasks.status / question 的地方不止一处，触发器一处都漏不掉。时刻、日期都取落库那一刻。
//   done      done_seq 加一（只有真完成才加，status.ts）
//   failed    有了新的一次失败（tasks.failed_at 记下新身份，db/schema-task-failure.ts）；续聊、旁路回合之后放回原来那次
//             失败不是新的失败 —— 跟系统通知、重派核对认同一个身份
//   question  挂上一个新的提问（自己问的、审查者问的、工作流问的都是同一列）；多题、候选变了也算新的一问
//   reviewed  工作区审查链落下最终结论（同 free-review-outcome.ts reviewChainVerdict）
//   schedule_ran  Bot 的定时（bot/schedules.ts，来源 bot-schedule:<id>:<代次>）送进了对话：写 sent 的那一笔（扫描投递、让位交接、
//             引导，哪个入口送的都一样；变成 sent 只发生一次，重试、补记不会记两遍）。摘要取**这一条消息正文里**的指令
//             （BOT_SCHEDULE_TASK_LABEL 之后那一段）：送的是哪句就记哪句，不反查之后可能改过的定时。
//             用户自己在对话上排的定时消息是他说的话，不算。
// 可见项目不在这里判：账照记，读的时候按此刻看得见的项目筛（bot/turn-routes.ts、bot/routes.ts）。
const LEDGER_ROW = "lower(hex(randomblob(10))), b.id, e.kind, date('now', 'localtime'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
// 先删再建：触发器的写法改了，旧库里那一份也得跟着换（IF NOT EXISTS 会留着旧的）。
const LEDGER_TRIGGERS = `
  DROP TRIGGER IF EXISTS bot_ledger_task_outcome;
  DROP TRIGGER IF EXISTS bot_ledger_review_verdict;
  DROP TRIGGER IF EXISTS bot_ledger_schedule_ran;
  DROP TRIGGER IF EXISTS bot_ledger_task_failed;
  CREATE TRIGGER bot_ledger_task_outcome AFTER UPDATE OF status, done_seq, question, question_options, question_items ON tasks
  WHEN NEW.dispatched_by IS NOT NULL BEGIN
    INSERT INTO bot_ledger (id, bot_id, kind, day, at, task_id, project_id, summary)
      SELECT ${LEDGER_ROW}, NEW.id, NEW.project_id, '「' || COALESCE(NULLIF(NEW.title, ''), NEW.id) || '」' || e.what
      FROM bots AS b, (
        SELECT 'done' AS kind, '完成' AS what WHERE NEW.done_seq > OLD.done_seq
        UNION ALL SELECT 'question', '提问：' || substr(NEW.question, 1, 300)
          WHERE NEW.question IS NOT NULL AND (NEW.question IS NOT OLD.question
            OR NEW.question_options IS NOT OLD.question_options OR NEW.question_items IS NOT OLD.question_items)
      ) AS e
      WHERE b.task_id = NEW.dispatched_by;
  END;
  CREATE TRIGGER bot_ledger_task_failed AFTER UPDATE OF failed_at ON tasks
  WHEN NEW.dispatched_by IS NOT NULL AND NEW.status = 'failed' AND NEW.failed_at IS NOT NULL AND OLD.failed_at IS NULL BEGIN
    INSERT INTO bot_ledger (id, bot_id, kind, day, at, task_id, project_id, summary)
      SELECT ${LEDGER_ROW}, NEW.id, NEW.project_id, '「' || COALESCE(NULLIF(NEW.title, ''), NEW.id) || '」失败'
      FROM bots AS b, (SELECT 'failed' AS kind) AS e
      WHERE b.task_id = NEW.dispatched_by;
  END;
  CREATE TRIGGER bot_ledger_review_verdict AFTER UPDATE OF status, current_round ON free_review_runs
  WHEN NEW.target_kind = 'workspace'
    AND (NEW.status IN ('passed', 'failed') OR (NEW.status = 'stopped' AND NEW.current_round > NEW.retry_limit))
    AND NOT (OLD.status = NEW.status AND (NEW.status <> 'stopped' OR OLD.current_round > OLD.retry_limit)) BEGIN
    INSERT INTO bot_ledger (id, bot_id, kind, day, at, task_id, project_id, summary)
      SELECT ${LEDGER_ROW}, t.id, t.project_id, '「' || COALESCE(NULLIF(t.title, ''), t.id) || '」' || e.what
      FROM tasks AS t JOIN bots AS b ON b.task_id = t.dispatched_by, (
        SELECT 'reviewed' AS kind, CASE NEW.status WHEN 'passed' THEN '审查通过' WHEN 'failed' THEN '审查没能给出结论' ELSE '审查没通过' END AS what
      ) AS e
      WHERE t.id = NEW.task_id;
  END;
  CREATE TRIGGER bot_ledger_schedule_ran AFTER UPDATE OF status ON scheduled_messages
  WHEN NEW.status = 'sent' AND OLD.status IS NOT 'sent' AND NEW.origin LIKE 'bot-schedule:%' BEGIN
    INSERT INTO bot_ledger (id, bot_id, kind, day, at, task_id, project_id, summary)
      SELECT ${LEDGER_ROW}, NULL, NULL,
        '定时：' || substr(CASE WHEN instr(NEW.text, '${BOT_SCHEDULE_TASK_LABEL}') > 0
          THEN substr(NEW.text, instr(NEW.text, '${BOT_SCHEDULE_TASK_LABEL}') + ${BOT_SCHEDULE_TASK_LABEL.length}) ELSE NEW.text END, 1, 300)
      FROM bots AS b, (SELECT 'schedule_ran' AS kind) AS e
      WHERE b.task_id = NEW.task_id;
  END;
`;
