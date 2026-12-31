import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { Client } from "./node-sqlite-client.js";

export const taskBackgroundRevisions = sqliteTable("task_background_revisions", {
  taskId: text("task_id").primaryKey(),
  revision: integer("revision").notNull().default(0),
});

export async function ensureTaskBackgroundSchema(client: Client): Promise<void> {
  await client.executeMultiple(`
    CREATE TABLE IF NOT EXISTS task_background_revisions (
      task_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0
    );
    CREATE TRIGGER IF NOT EXISTS task_background_delete AFTER DELETE ON tasks BEGIN
      DELETE FROM task_background_revisions WHERE task_id = OLD.id;
    END;
  `);
  // 每张表声明两件事:**哪几列的变化算后台事实**,以及**整行的出现/消失算不算**。
  //
  // `rowLifecycle:false` 是给 `sessions` 的:它每一回合都新增一行、删任务时整批删,
  // 而「新开一条会话」本身不是后台事实(任务行自己的 updated_at 已经动了)。只盯那一列,
  // 把水位留给真正只有这里看得见的那些变化。
  const watched: { table: string; columns: string[]; rowLifecycle: boolean }[] = [
    { table: "monitors", columns: ["status", "task_id"], rowLifecycle: true },
    { table: "accept_gate_runs", columns: ["status", "task_id", "process_pending"], rowLifecycle: true },
    // 「这条会话卡在上游连不上」(回合级停滞看门狗,见 ../turn-stall.ts)。它只住在 sessions
    // 上,改它不会动 tasks.updated_at —— 少了这道水位,前端那套快照合并分不出哪一份的后台
    // 字段更新(web/src/lib/taskSnapshot.ts)。
    { table: "sessions", columns: ["upstream_stalled_since"], rowLifecycle: false },
    // 审查、辩论 / 讨论、顾问占着任务的那一段（../aside-turns.ts）：冲突标记跟着收起、跟着回来。
    { table: "free_review_runs", columns: ["status", "task_id"], rowLifecycle: true },
    { table: "free_review_debates", columns: ["status", "task_id"], rowLifecycle: true },
    { table: "review_advices", columns: ["status", "resume_epoch", "task_id"], rowLifecycle: true },
  ];
  // 「等你裁定」(Task.disputeOpen) 住在审查轮次上,轮次行不直接记任务 id,要经它那条审查链去找。
  // 盯的是判据(free-review-awaiting-ruling.ts)里会变的那几列;插入时就带着驳回的(接力导入)也算。
  const disputeColumns = ["dispute_reason", "dispute_defer_reason", "dispute_resolution", "dispute_superseded_at"];
  const bumpRun = (record: string) => `
    INSERT INTO task_background_revisions (task_id, revision)
      SELECT task_id, 1 FROM free_review_runs WHERE id = ${record}.run_id
      ON CONFLICT(task_id) DO UPDATE SET revision = revision + 1;
  `;
  await client.executeMultiple(`
    CREATE TRIGGER IF NOT EXISTS free_review_rounds_dispute_background_update
      AFTER UPDATE OF ${disputeColumns.join(", ")} ON free_review_rounds
      WHEN ${disputeColumns.map((column) => `OLD.${column} IS NOT NEW.${column}`).join(" OR ")} BEGIN
      ${bumpRun("NEW")}
    END;
    CREATE TRIGGER IF NOT EXISTS free_review_rounds_dispute_background_insert AFTER INSERT ON free_review_rounds
      WHEN NEW.dispute_reason IS NOT NULL OR NEW.dispute_defer_reason IS NOT NULL BEGIN
      ${bumpRun("NEW")}
    END;
  `);
  // 后台事实里也用到任务行自己的几列：冲突标记看它是不是在等合并，顾问占没占着看方向世代。它们一变，那几格就可能跟着
  // 变，版本也要往前走 —— 不然同一个版本号下会有两份不一样的事实，迟到的旧快照就能盖掉新的。
  const taskColumns = ["status", "stage", "archived", "use_worktree", "workflow", "workflow_at", "direction_epoch"];
  await client.executeMultiple(`
    CREATE TRIGGER IF NOT EXISTS tasks_background_update AFTER UPDATE OF ${taskColumns.join(", ")} ON tasks
      WHEN ${taskColumns.map((column) => `OLD.${column} IS NOT NEW.${column}`).join(" OR ")} BEGIN
      INSERT INTO task_background_revisions (task_id, revision) VALUES (NEW.id, 1)
        ON CONFLICT(task_id) DO UPDATE SET revision = revision + 1;
    END;
  `);
  // 框顶挂着的活（../dispatch-suggestion.ts）也按这个版本号合并：挂上、拿掉常常紧跟着起一轮，那一轮的状态事件只带新的更新
  // 时刻、不带这一列，光比更新时刻的话，在途的那份快照会整份作废。归一要看的三列连同收回记录，动了哪一列都算。
  const suggestionColumns = ["question", "dispatch_suggestions", "dispatch_plan", "dispatch_withdrawals"];
  await client.executeMultiple(`
    CREATE TRIGGER IF NOT EXISTS tasks_suggestions_background_update AFTER UPDATE OF ${suggestionColumns.join(", ")} ON tasks
      WHEN ${suggestionColumns.map((column) => `OLD.${column} IS NOT NEW.${column}`).join(" OR ")} BEGIN
      INSERT INTO task_background_revisions (task_id, revision) VALUES (NEW.id, 1)
        ON CONFLICT(task_id) DO UPDATE SET revision = revision + 1;
    END;
  `);
  for (const { table, columns, rowLifecycle } of watched) {
    const changed = columns.map((column) => `OLD.${column} IS NOT NEW.${column}`).join(" OR ");
    const bump = (record: string, condition = "1") => `
      INSERT INTO task_background_revisions (task_id, revision)
        SELECT id, 1 FROM tasks WHERE id = ${record}.task_id AND ${condition}
        ON CONFLICT(task_id) DO UPDATE SET revision = revision + 1;
    `;
    if (rowLifecycle) {
      await client.executeMultiple(`
        CREATE TRIGGER IF NOT EXISTS ${table}_background_insert AFTER INSERT ON ${table} BEGIN
          ${bump("NEW")}
        END;
        CREATE TRIGGER IF NOT EXISTS ${table}_background_delete AFTER DELETE ON ${table} BEGIN
          ${bump("OLD")}
        END;
      `);
    }
    await client.executeMultiple(`
      CREATE TRIGGER IF NOT EXISTS ${table}_background_update AFTER UPDATE OF ${columns.join(", ")} ON ${table}
        WHEN ${changed} BEGIN
        ${bump("NEW")}
        ${bump("OLD", "OLD.task_id IS NOT NEW.task_id")}
      END;
    `);
  }
}
