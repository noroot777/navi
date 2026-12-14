// 「这一次失败」的身份（tasks.failed_at）：系统通知 / 飞书卡片的失败代次、重试与 Bot 重派核对的 expectedFailure、
// Bot 回报的暂缓与作废，读的都是它（task-result-version.ts `failureVersionOf`）。
//
// 为什么不用结束时刻：失败任务上的续聊、旁路回合（审查、压缩、计划）跑起来会清掉 ended_at，结束时把原来那次失败放回去
// 又写一个新的结束时刻 —— 同一次失败换了身份，看着像又失败了一次；而「排着的那条失败回报已经过时」也就判错了，
// 回报被取消、之后又按身份去重不再补（自由审查实测）。放回去的路不止一条（正常结算、启动失败、撤回起跑、停止），
// 有的先清 follow_up_from 再写状态，按「这一笔是不是放回」去认会漏。所以反过来认**替换**，只有一处：
//   清    任务的执行开跑（status 写成 running，而这一回合不是从失败上接着聊的：follow_up_from / follow_up_held_from
//         都不是 failed）—— 原来那次失败被重跑掉了；
//   记    落到 failed、身份还空着：这一次是新的失败，记下它的结束时刻（跟原来的身份同一个值，存量卡片、账都对得上）。
// 续聊和旁路回合开跑不清，所以不管哪条路放回原来的失败，身份都还是那一次。
// 用触发器而不是在 status.ts 里写：改状态的不只 setTaskStatus 一个入口，落位、撤回起跑也有直接写库的。
import type { Client } from "./node-sqlite-client.js";

const FAILED_AT = "COALESCE(NEW.ended_at, NEW.updated_at)";

export async function ensureTaskFailureSchema(client: Client): Promise<void> {
  // 存量失败行：补成原来的身份（结束时刻），已经记过的不动。
  await client.execute("UPDATE tasks SET failed_at = COALESCE(ended_at, updated_at) WHERE status = 'failed' AND failed_at IS NULL");
  // 先删再建：写法改了，旧库里那一份也得跟着换。
  await client.executeMultiple(`
    DROP TRIGGER IF EXISTS task_failure_replaced;
    DROP TRIGGER IF EXISTS task_failure_landed;
    DROP TRIGGER IF EXISTS task_failure_inserted;
    CREATE TRIGGER task_failure_replaced AFTER UPDATE OF status ON tasks
    WHEN NEW.status = 'running' AND NEW.failed_at IS NOT NULL
      AND NEW.follow_up_from IS NOT 'failed' AND NEW.follow_up_held_from IS NOT 'failed' BEGIN
      UPDATE tasks SET failed_at = NULL WHERE id = NEW.id;
    END;
    CREATE TRIGGER task_failure_landed AFTER UPDATE OF status ON tasks
    WHEN NEW.status = 'failed' AND NEW.failed_at IS NULL BEGIN
      UPDATE tasks SET failed_at = ${FAILED_AT} WHERE id = NEW.id;
    END;
    CREATE TRIGGER task_failure_inserted AFTER INSERT ON tasks
    WHEN NEW.status = 'failed' AND NEW.failed_at IS NULL BEGIN
      UPDATE tasks SET failed_at = ${FAILED_AT} WHERE id = NEW.id;
    END;
  `);
}
