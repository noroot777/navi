// 顾问那两张表：谁来当顾问（按归属人一条），和每次看方向的记录（@navi/shared/review-advice）。
// 建表跟表定义放同一个文件，理由同 schema-free-workflow.ts；整份由 schema.ts 再导出。
import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { AdviceQuestion, ReviewAdviceSubmission } from "@navi/shared/review-advice";
import type { Client } from "./node-sqlite-client.js";

export const reviewAdvisors = sqliteTable("review_advisors", {
  /** 归属人；自用模式没有归属人，存空串（主键不能为空）。 */
  owner: text("owner").primaryKey(),
  agentType: text("agent_type").notNull(),
  executorId: text("executor_id"),
  model: text("model"),
  reasoningEffort: text("reasoning_effort"),
  updatedAt: text("updated_at").notNull(),
});

export const reviewAdvices = sqliteTable(
  "review_advices",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id").notNull(),
    trigger: text("trigger").notNull(),
    status: text("status").notNull(),
    runId: text("run_id"),
    round: integer("round"),
    /** 这次问的是哪几条谱系（起点编号）。「同一条谱系只问一次」按它认，失败的那次也算问过。 */
    lineages: text("lineages", { mode: "json" }).$type<string[]>().notNull(),
    previousId: text("previous_id"),
    userNote: text("user_note"),
    // 问的那一刻的顾问配置：之后改了设置，这一次照旧按这份跑。
    agentType: text("agent_type"),
    executorId: text("executor_id"),
    model: text("model"),
    reasoningEffort: text("reasoning_effort"),
    /** 建这条记录时任务的方向世代；起跑前核它，变了就说明任务已经换了方向，不问了。 */
    epoch: integer("epoch").notNull(),
    /** 顾问的回合交出去的时刻；null = 还没轮到（驳回那一次要等执行者这一轮收尾）。 */
    launchedAt: text("launched_at"),
    deadlineAt: text("deadline_at"),
    /** 问完要不要自己把这一轮的修复接着发出去（自动复审还有轮数时）。 */
    repairAfter: integer("repair_after", { mode: "boolean" }).notNull().default(false),
    /** 非空 = 问完之后有一笔还没办完的事（发修复、记裁定、把选择题摆给用户），办之前核任务还停在这个方向世代。 */
    resumeEpoch: integer("resume_epoch"),
    conclusion: text("conclusion"),
    submission: text("submission", { mode: "json" }).$type<ReviewAdviceSubmission>(),
    question: text("question", { mode: "json" }).$type<AdviceQuestion>(),
    submittedAt: text("submitted_at"),
    decidedBy: text("decided_by"),
    decidedAt: text("decided_at"),
    chosen: integer("chosen"),
    userReply: text("user_reply"),
    /** 用户定了、但这件事的来龙去脉还没随一个正常结束的执行回合交到执行者手上。 */
    briefPending: integer("brief_pending", { mode: "boolean" }).notNull().default(false),
    /** 结论随修复交接（或直接派给执行者的那一轮）交出去的时刻：交到手上了才要它表态。 */
    handedAt: text("handed_at"),
    stance: text("stance"),
    stanceSummary: text("stance_summary"),
    stanceReason: text("stance_reason"),
    stancePlan: text("stance_plan"),
    stanceAt: text("stance_at"),
    /** 交卷时提醒过一次「还没表态」；第二次放行，不拿一条记录卡住任务。 */
    stanceRemindedAt: text("stance_reminded_at"),
    overturnedAt: text("overturned_at"),
    overturnNote: text("overturn_note"),
    endedNote: text("ended_note"),
    createdAt: text("created_at").notNull(),
    finishedAt: text("finished_at"),
  },
  (t) => ({
    taskIdx: index("review_advices_task_idx").on(t.taskId, t.createdAt),
    /** 一条任务同一时刻至多一次询问在进行。 */
    runningIdx: uniqueIndex("review_advices_running_idx").on(t.taskId).where(sql`${t.status} = 'running'`),
  }),
);

export async function ensureReviewAdviceSchema(client: Client): Promise<void> {
  await client.executeMultiple(`
    CREATE TABLE IF NOT EXISTS review_advisors (
      owner TEXT PRIMARY KEY, agent_type TEXT NOT NULL, executor_id TEXT,
      model TEXT, reasoning_effort TEXT, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS review_advices (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL, trigger TEXT NOT NULL, status TEXT NOT NULL,
      run_id TEXT, round INTEGER, lineages TEXT NOT NULL, previous_id TEXT, user_note TEXT,
      agent_type TEXT, executor_id TEXT, model TEXT, reasoning_effort TEXT,
      epoch INTEGER NOT NULL, launched_at TEXT, deadline_at TEXT,
      repair_after INTEGER NOT NULL DEFAULT 0, resume_epoch INTEGER,
      conclusion TEXT, submission TEXT, question TEXT, submitted_at TEXT,
      decided_by TEXT, decided_at TEXT, chosen INTEGER, user_reply TEXT,
      brief_pending INTEGER NOT NULL DEFAULT 0,
      handed_at TEXT, stance TEXT, stance_summary TEXT, stance_reason TEXT, stance_plan TEXT, stance_at TEXT, stance_reminded_at TEXT,
      overturned_at TEXT, overturn_note TEXT, ended_note TEXT,
      created_at TEXT NOT NULL, finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS review_advices_task_idx ON review_advices (task_id, created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS review_advices_running_idx ON review_advices (task_id) WHERE status = 'running';
  `);
}
