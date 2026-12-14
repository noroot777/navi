// 续跑回合尾部那条「你现在在干什么」的审查 / 验证提醒（从 orchestrator.ts 搬出来）。
//
// 每回合都重贴一遍：验证轮可能中途提问、被打断再续跑，那些回合都不带最初那段协议，只有从任务状态
// 派生的提醒能跟到底。照常算（这三条提醒顺带刷新本轮的回归证据清单，少刷一次就是清单停在上一轮）；
// 正文已经逐字讲过的那几段**静态契约**由 `assembleTurnPrompt` 摘掉，本轮的证据状态、清单入口和正文
// 没覆盖到的读法一律留着。去重放在拼装那一层，不放在这里：放这里就成了每个投递点各判一次，漏判一次
// 就是一条双份消息（或者少一条本轮才有的警告）。
import type { tasks } from "./db/schema.js";
import { reviewReminderFor, verifyReminderFor } from "./review-prompts.js";
import { freeReviewReminder } from "./free-workflow.js";
import { NO_REMINDER, type TurnReminder } from "./turn-prompt.js";

export async function turnReviewReminder(task: typeof tasks.$inferSelect, freeReviewTurn: boolean): Promise<TurnReminder> {
  return task.reviewOf
    ? await reviewReminderFor(task)
    : task.verifyRound
      ? await verifyReminderFor(task.id, task.verifyRound)
      : freeReviewTurn
        ? await freeReviewReminder(task.id)
        : NO_REMINDER;
}
