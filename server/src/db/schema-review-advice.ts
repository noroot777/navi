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
    /** 这次问的是哪几条谱系（起点编号）。「同一条谱系只问一次」按它认，没问出判断的那次不算。 */
    lineages: text("lineages", { mode: "json" }).$type<string[]>().notNull(),
    previousId: text("previous_id"),
    userNote: text("user_note"),
    // 问的那一刻的顾问配置：之后改了设置，这一次照旧按这份跑。
    agentType: text("agent_type"),
    executorId: text("executor_id"),
    model: text("model"),
    reasoningEffort: text("reasoning_effort"),
    /** 建这条记录时任务的方向世代；起跑前核它，变了就说明任务已经换了方向，不问了。没问成的改记收掉那一刻的。 */
    epoch: integer("epoch").notNull(),
    /** 顾问的回合交出去的时刻；null = 还没轮到（驳回那一次要等执行者这一轮收尾）。 */
    launchedAt: text("launched_at"),
    /** 那一回合跑在哪条会话上：起跑前就定下，会话里它说的话、结算时它的回合都按这个认。 */
    sessionId: text("session_id"),
    deadlineAt: text("deadline_at"),
    /** 问完要不要自己把这一轮的修复接着发出去（自动复审还有轮数时）。 */
    repairAfter: integer("repair_after", { mode: "boolean" }).notNull().default(false),
    /** 非空 = 问完之后有一笔还没办完的事（发修复、记裁定、把选择题摆给用户），办之前核任务还停在这个方向世代。 */
    resumeEpoch: integer("resume_epoch"),
    conclusion: text("conclusion"),
    submission: text("submission", { mode: "json" }).$type<ReviewAdviceSubmission>(),
    question: text("question", { mode: "json" }).$type<AdviceQuestion>(),
    /** 摆成了任务上的哪一次提问（`tasks.wait_ownership` 里那一格的占位），和摆出去的时刻。 */
    askedOccupancy: text("asked_occupancy"),
    askedAt: text("asked_at"),
    /** 用户用哪一条待发送消息定的它，或推翻的它（还在等他时：正往里送、冲着它来的那一句）。撤回与送达按它认（advice/asked.ts）。 */
    decisionMessageId: text("decision_message_id"),
    submittedAt: text("submitted_at"),
    decidedBy: text("decided_by"),
    decidedAt: text("decided_at"),
    chosen: integer("chosen"),
    userReply: text("user_reply"),
    /** 用户选了到此为止，只记了决定、没有叫醒执行者（advice/halt.ts）：会话里没有他那句答复。 */
    quiet: integer("quiet", { mode: "boolean" }).notNull().default(false),
    /** 用户定了、但这件事的来龙去脉还没随一个正常结束的执行回合交到执行者手上。 */
    briefPending: integer("brief_pending", { mode: "boolean" }).notNull().default(false),
    /** 交到执行者手上的时刻：顾问定的，是结论随修复交接（或直接派给它的那一轮）出去，交到手上了才要它表态；用户定的，是来龙去脉附进了哪一轮。 */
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
      epoch INTEGER NOT NULL, launched_at TEXT, session_id TEXT, deadline_at TEXT,
      repair_after INTEGER NOT NULL DEFAULT 0, resume_epoch INTEGER,
      conclusion TEXT, submission TEXT, question TEXT,
      asked_occupancy TEXT, asked_at TEXT, decision_message_id TEXT, submitted_at TEXT,
      decided_by TEXT, decided_at TEXT, chosen INTEGER, user_reply TEXT, quiet INTEGER NOT NULL DEFAULT 0,
      brief_pending INTEGER NOT NULL DEFAULT 0,
      handed_at TEXT, stance TEXT, stance_summary TEXT, stance_reason TEXT, stance_plan TEXT, stance_at TEXT, stance_reminded_at TEXT,
      overturned_at TEXT, overturn_note TEXT, ended_note TEXT,
      created_at TEXT NOT NULL, finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS review_advices_task_idx ON review_advices (task_id, created_at);
    -- 早先的版本没有下面这条唯一约束，库里可能留着同一条任务的两次「进行中」：起跑了的优先，其次留新的，其余收掉。
    UPDATE review_advices SET status = 'superseded', ended_note = '同一条任务上另有一次询问在进行，这一次没有问完',
      finished_at = COALESCE(finished_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    WHERE id IN (SELECT id FROM (
      SELECT id, ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY launched_at IS NULL, created_at DESC, id DESC) AS nth
      FROM review_advices WHERE status = 'running') WHERE nth > 1);
    CREATE UNIQUE INDEX IF NOT EXISTS review_advices_running_idx ON review_advices (task_id) WHERE status = 'running';
  `);
  const columns = new Set((await client.execute("PRAGMA table_info(review_advices)")).rows.map((row) => String(row.name)));
  for (const column of ["session_id", "asked_occupancy", "asked_at", "decision_message_id"]) {
    if (!columns.has(column)) await client.execute(`ALTER TABLE review_advices ADD COLUMN ${column} TEXT`);
  }
  if (!columns.has("quiet")) await client.execute("ALTER TABLE review_advices ADD COLUMN quiet INTEGER NOT NULL DEFAULT 0");
  // 早先的版本没记摆成了哪一次提问：那时任务上有提问、又有一道在等用户的，两者就是同一道，补上占位。
  if (!columns.has("asked_occupancy")) await client.execute(`
    UPDATE review_advices SET asked_occupancy = (SELECT json_extract(t.wait_ownership, '$.question.occupancy') FROM tasks t WHERE t.id = task_id AND t.question IS NOT NULL)
    WHERE status = 'awaiting_user' AND trigger <> 'dispute' AND resume_epoch IS NULL`);
}
