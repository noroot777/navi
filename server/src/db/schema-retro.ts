// 「工作回顾」的六张表（整理流水线在 server/src/retro/，形状在 shared/src/retro.ts）。
//
//  · retro_units —— **记账**：哪个回合（`turn:<会话>:<回合起点>`，跟 session_turns 的唯一键同一个身份）、
//    哪一轮审查结论（`review:<轮次 id>`）已经整理过、结果是什么。不在这张表里 = 还没整理。
//    整理流水线的「排队」就是拿 session_turns / free_review_rounds 减去这张表，不在内存里另记一份：
//    重启之后不丢、不重复，补历史和打开时补齐也都是同一张账。
//  · retro_events / retro_event_days / retro_event_tasks —— 一件事、它按天的经过、它挂着的任务。
//    `merged_into` 非空 = 被每日收口并进了另一件，读端不再列它（留着是为了合并前记下的引用还找得回来）。
//  · retro_decisions —— 关键决策。`status`：candidate = 记步骤时顺手标的候选，kept = 每日收口挑出来的。
//    读端只列 kept；候选一直留着，那天再被标脏、重新收口时还要拿来挑。
//  · retro_days —— 哪个项目的哪一天**有新东西还没收口**（`dirty`）。每日收口只处理这些，收完清掉；
//    补历史晚到的步骤会把那天重新标脏，下一次收口照样收得到。
//  · retro_redo —— 排着的「重新整理某一天」。落库是因为它先清后建：清完那一刻起旧结果就没了，作业要是只在
//    内存里，重启或中途失败就再也补不回来（`phase` = cleared 之后续跑不再清第二遍）。
//  · retro_meta —— 几个单值：本功能从什么时候开始记（之前的算历史）、每日收口上次跑在哪天哪一刻。
//
// 「新旧」按**事实发生的时刻**认，不按整理的先后：补历史、重新整理以前某天都是后整理旧事实。事的状态和
// 每天那句（gist / open）各带一个 `fact_at` = 写下它的那批回合里最晚的收尾时刻，更早的事实不许覆盖更晚的。
// 时刻和内容是一对，只能一起动：写入（apply.ts）只在事实更晚时连内容带时刻一起换；合并（merge.ts）内容
// 跟着更晚的那份走；清掉撑着现状的那天时（merge.ts refreshSpan）时刻降下来，并标脏剩下的最后一天重写现状；
// 收口（consolidate.ts）只在收的是那件事的最后一天时改写现状。
import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { Client } from "./node-sqlite-client.js";

export const retroUnits = sqliteTable("retro_units", {
  key: text("key").primaryKey(),
  taskId: text("task_id").notNull(),
  projectId: text("project_id").notNull(),
  /** 这个回合 / 这轮审查收尾的时刻；日子按它切。 */
  at: text("at").notNull(),
  day: text("day").notNull(),
  /**
   * done = 归到了事上；skipped = 例行回合或模型说没东西可记；failed = 重试过还是拿不到合格输出；
   * unreadable = 正文这次没读出来（文件缺了、读盘出错）—— 不算整理过，过一阵再试（units.ts）。
   */
  status: text("status").notNull(),
  eventKey: text("event_key"),
  note: text("note"),
  processedAt: text("processed_at").notNull(),
}, (t) => [index("retro_units_project_day").on(t.projectId, t.day)]);

export const retroEvents = sqliteTable("retro_events", {
  key: text("key").primaryKey(),
  projectId: text("project_id").notNull(),
  title: text("title").notNull(),
  summary: text("summary").notNull(),
  state: text("state").notNull(),
  firstDay: text("first_day").notNull(),
  lastDay: text("last_day").notNull(),
  mergedInto: text("merged_into"),
  /** 状态（和标题）出自多晚的事实；更早的事实不改它们。 */
  factAt: text("fact_at").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (t) => [index("retro_events_project").on(t.projectId, t.lastDay)]);

export const retroEventDays = sqliteTable("retro_event_days", {
  eventKey: text("event_key").notNull(),
  day: text("day").notNull(),
  gist: text("gist").notNull(),
  open: text("open"),
  /** JSON：RetroStep[]，按时间排好。 */
  steps: text("steps").notNull(),
  /** 这天那句（gist / open）出自多晚的事实。 */
  factAt: text("fact_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (t) => [primaryKey({ columns: [t.eventKey, t.day] })]);

export const retroEventTasks = sqliteTable("retro_event_tasks", {
  eventKey: text("event_key").notNull(),
  taskId: text("task_id").notNull(),
}, (t) => [primaryKey({ columns: [t.eventKey, t.taskId] })]);

export const retroDecisions = sqliteTable("retro_decisions", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull(),
  eventKey: text("event_key").notNull(),
  taskId: text("task_id"),
  day: text("day").notNull(),
  time: text("time").notNull(),
  who: text("who").notNull(),
  decision: text("decision").notNull(),
  why: text("why").notNull(),
  instead: text("instead"),
  status: text("status").notNull(),
  createdAt: text("created_at").notNull(),
}, (t) => [index("retro_decisions_project_day").on(t.projectId, t.day)]);

export const retroDays = sqliteTable("retro_days", {
  projectId: text("project_id").notNull(),
  day: text("day").notNull(),
  dirty: integer("dirty", { mode: "boolean" }).notNull(),
  consolidatedAt: text("consolidated_at"),
}, (t) => [primaryKey({ columns: [t.projectId, t.day] })]);

export const retroRedo = sqliteTable("retro_redo", {
  projectId: text("project_id").notNull(),
  day: text("day").notNull(),
  /** queued = 还没清；cleared = 旧结果已清，正在按回合重建。 */
  phase: text("phase").notNull(),
  requestedAt: text("requested_at").notNull(),
}, (t) => [primaryKey({ columns: [t.projectId, t.day] })]);

export const retroMeta = sqliteTable("retro_meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

export async function ensureRetroSchema(client: Client): Promise<void> {
  await client.executeMultiple(`
    CREATE TABLE IF NOT EXISTS retro_units (
      key TEXT PRIMARY KEY, task_id TEXT NOT NULL, project_id TEXT NOT NULL, at TEXT NOT NULL,
      day TEXT NOT NULL, status TEXT NOT NULL, event_key TEXT, note TEXT, processed_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS retro_units_project_day ON retro_units(project_id, day);
    CREATE TABLE IF NOT EXISTS retro_events (
      key TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL,
      state TEXT NOT NULL, first_day TEXT NOT NULL, last_day TEXT NOT NULL, merged_into TEXT,
      fact_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS retro_events_project ON retro_events(project_id, last_day);
    CREATE TABLE IF NOT EXISTS retro_event_days (
      event_key TEXT NOT NULL, day TEXT NOT NULL, gist TEXT NOT NULL, open TEXT, steps TEXT NOT NULL,
      fact_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(event_key, day)
    );
    CREATE TABLE IF NOT EXISTS retro_event_tasks (
      event_key TEXT NOT NULL, task_id TEXT NOT NULL, PRIMARY KEY(event_key, task_id)
    );
    CREATE TABLE IF NOT EXISTS retro_decisions (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, event_key TEXT NOT NULL, task_id TEXT,
      day TEXT NOT NULL, time TEXT NOT NULL, who TEXT NOT NULL, decision TEXT NOT NULL, why TEXT NOT NULL,
      instead TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS retro_decisions_project_day ON retro_decisions(project_id, day);
    CREATE TABLE IF NOT EXISTS retro_days (
      project_id TEXT NOT NULL, day TEXT NOT NULL, dirty INTEGER NOT NULL, consolidated_at TEXT,
      PRIMARY KEY(project_id, day)
    );
    CREATE TABLE IF NOT EXISTS retro_redo (
      project_id TEXT NOT NULL, day TEXT NOT NULL, phase TEXT NOT NULL, requested_at TEXT NOT NULL,
      PRIMARY KEY(project_id, day)
    );
    CREATE TABLE IF NOT EXISTS retro_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
}
