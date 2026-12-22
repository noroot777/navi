// 「合不到一起」这件事的两张表：把冲突交给任务自己去解的那份账（conflict_handoffs，用法见 ../conflict-ledger.ts），
// 和「等验收的任务此刻能不能合进目标分支」的预演结果（task_merge_checks，../merge-conflict-watch.ts）。
//
// 都不被别的表引用，建表自成一个单元；`ensureSchema()` 只留一行调用。
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { Client } from "./node-sqlite-client.js";

/**
 * 冲突的另一方。`name` = 写给人看的名字（任务带「」，分支不带）；`branch` 目标分支名，只有 target 有；
 * `after` = 开工合代码时排在去解的那条后面（没有就是排在它前面），再判合不合得来时照这个先后。
 */
export type ConflictParty = { kind: "task" | "target"; id: string; name: string; commit: string; branch?: string; after?: true };

/**
 * 一次交接一行，永久留着：「同一对只自动叫醒一次」「重启后不重复叫醒」都靠它。
 *
 * - `id` 同时是投递凭据：随那句话落进会话（用户回合的 eventKey），重启后拿它查送没送到。
 * - `kind`：target = 和要合入的分支冲突（验收撞上的、用户点了「让它解」的）；prerequisite = 下游要开工、
 *   几条前置合不到一起。
 * - `sourceCommit` = 交接那一刻它自己的分支头；`others` = 另外几方和各自的提交；`files` = 冲突文件。
 * - `phase`：queued 排着 / delivering 正在投递 / delivered 收下了、在解 / review_due 解完了、欠一轮重新审查；
 *   这四档算在办，一个任务同时至多一份（唯一索引守着）。resolved 解掉了 / ended 那一轮结束了没解掉 /
 *   failed 没送到 是定论。
 * - `reviewRunId` = 交接时最近那条工作区审查（只有 prerequisite 记）：解完照它的配置重新审；空 = 没审过，解完即可。
 * - `attempts` = 欠着的那一步（确认解没解掉、重新开审）连着没办成几次。
 */
export const conflictHandoffs = sqliteTable("conflict_handoffs", {
  id: text("id").primaryKey(),
  taskId: text("task_id").notNull(),
  kind: text("kind").$type<"target" | "prerequisite">().notNull(),
  sourceCommit: text("source_commit"),
  others: text("others", { mode: "json" }).$type<ConflictParty[]>().notNull(),
  files: text("files", { mode: "json" }).$type<string[]>().notNull(),
  prompt: text("prompt").notNull(),
  phase: text("phase").$type<"queued" | "delivering" | "delivered" | "review_due" | "resolved" | "ended" | "failed">().notNull(),
  note: text("note"),
  reviewRunId: text("review_run_id"),
  attempts: integer("attempts").notNull().default(0),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (t) => ({ byTask: index("conflict_handoffs_task_idx").on(t.taskId) }));

/**
 * 每条等验收的任务一行：它的分支头合进目标分支头会不会冲突。两个提交就是缓存键，都没动就不再跑 git。
 * `unknown` = git 出错、或仓库配了自己的合并驱动预演不了：没算出来，不当冲突。
 */
export const taskMergeChecks = sqliteTable("task_merge_checks", {
  taskId: text("task_id").primaryKey(),
  sourceCommit: text("source_commit").notNull(),
  targetBranch: text("target_branch").notNull(),
  targetCommit: text("target_commit").notNull(),
  state: text("state").$type<"clean" | "conflict" | "unknown">().notNull(),
  files: text("files", { mode: "json" }).$type<string[]>().notNull(),
  checkedAt: text("checked_at").notNull(),
});

export async function ensureMergeConflictSchema(client: Client): Promise<void> {
  await client.executeMultiple(`
    CREATE TABLE IF NOT EXISTS conflict_handoffs (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL, kind TEXT NOT NULL, source_commit TEXT,
      others TEXT NOT NULL, files TEXT NOT NULL, prompt TEXT NOT NULL, phase TEXT NOT NULL, note TEXT,
      review_run_id TEXT, attempts INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS conflict_handoffs_task_idx ON conflict_handoffs (task_id);
    CREATE UNIQUE INDEX IF NOT EXISTS conflict_handoffs_active_idx ON conflict_handoffs (task_id)
      WHERE phase IN ('queued', 'delivering', 'delivered', 'review_due');
    CREATE TABLE IF NOT EXISTS task_merge_checks (
      task_id TEXT PRIMARY KEY, source_commit TEXT NOT NULL, target_branch TEXT NOT NULL, target_commit TEXT NOT NULL,
      state TEXT NOT NULL, files TEXT NOT NULL, checked_at TEXT NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS merge_conflict_task_delete AFTER DELETE ON tasks BEGIN
      DELETE FROM conflict_handoffs WHERE task_id = OLD.id;
      DELETE FROM task_merge_checks WHERE task_id = OLD.id;
    END;
  `);
}
