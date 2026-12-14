// 派出的任务完成、失败、提问时叫醒派它的 Bot（docs/bots.md §4）。
//
// 跟团队调度者的唤醒是同一个触发点：settleTaskStatus 结算完一个回合，按落位调 `notify`（settle-status.ts），
// 那里同时调团队调度者（team/inbox.ts）和这里。区别只在送达：调度者是常驻进程，消息直接写 stdin；Bot 的对话
// 是一条按回合起跑的任务，消息进它的待发送托盘（origin = BOT_WAKE_ORIGIN），对话一空就送进去、开一个系统
// 代写的回合（会话里显示成「Navi 送来的」，不冒充用户说话）。所以忙时排队、重启不丢、暂停时按住、用户的话
// 排在前面，都是待发送消息那套现成的（pending-verdict.ts `botAutoWake`、pending-monitor-batch.ts 排序）。
//
// 几条一起回来只叫醒一次：还没送出去的那条唤醒消息里接着添一行，而不是一条一个回合。
//
// 续聊回合不叫：那是有人在已结束的任务里接着聊，不是派出去的活有了结果。
import { and, eq, isNull, sql } from "drizzle-orm";
import { BOT_WAKE_ORIGIN } from "@navi/shared/bot";
import { db } from "../db/index.js";
import { projects, scheduledMessages, tasks } from "../db/schema.js";
import { withOptions } from "../team/inbox.js";
import { botOfTask } from "./registry.js";
import { noteBotLedger, retriedTimes } from "./ledger.js";

export type BotWakeKind = "done" | "failed" | "failed_unconfirmed" | "question";

type DispatchedTask = typeof tasks.$inferSelect;

const HEADER = "【派出的任务有了结果】这条是 Navi 自动送来的，不是用户说的话。";
const FOOTER = [
  "怎么处理：",
  "- 完成的：用一两句话告诉用户结果，提醒他去验收。验收、合并、推送都是用户的，你做不了。",
  "- 失败的：先用 get_task / read_task_transcript 看原因。明显可修的（环境没起来、网络抖动一类）用 run_task 重派一次，同一条任务最多一次；修不了就告诉用户原因。",
  "- 提问的：答案在你的记忆或这段对话里写得很清楚，就用 answer_question 代答，并在回复里说一声答了什么；拿不准就把问题转给用户，等用户在这里答复后再用 answer_question 送回那条任务。",
  "- 没有值得告诉用户的就不发言。",
].join("\n");
const SEPARATOR = `\n\n${FOOTER}`;

export async function notifyDispatchingBot(task: DispatchedTask, kind: BotWakeKind, question?: string | null, outputHint?: string): Promise<void> {
  const bot = await botOfTask(task.dispatchedBy);
  if (!bot) return;
  const project = (await db.select({ name: projects.name }).from(projects).where(eq(projects.id, task.projectId))).at(0);
  const ref = `「${task.title || task.id}」（项目 ${project?.name ?? task.projectId}，任务 ${task.id}）`;
  const failed = kind === "failed" || kind === "failed_unconfirmed";
  const retried = failed ? await retriedTimes(task.id) : 0;
  const line = kind === "done"
    ? `· 完成：${ref}`
    : kind === "question"
      ? `· 提问：${ref}\n${indent(withOptions(task, question))}`
      : `· 失败：${ref}${kind === "failed_unconfirmed" ? "：这一轮结束时没有确认完成" : ""}。`
        + (outputHint?.trim() ? ` ${outputHint.trim()}` : "")
        + (retried ? " 这条已经重派过一次，不能再重派。" : "");
  noteBotLedger({
    botId: bot.id, kind: failed ? "failed" : kind, taskId: task.id, projectId: task.projectId,
    summary: kind === "question" ? `「${task.title || task.id}」提问：${question ?? task.question ?? ""}` : `「${task.title || task.id}」${failed ? "失败" : "完成"}`,
  });
  await enqueueWake(bot.taskId, bot.ownerUserId, line);
}

function indent(text: string): string {
  return text.split("\n").map((row) => `  ${row}`).join("\n");
}

/** 并进还没送出去的那条唤醒（正在送的不碰），没有就新排一条。 */
async function enqueueWake(conversationId: string, owner: string | null, line: string): Promise<void> {
  // 动态 import：pending-messages 那条链会绕回结算（settle-status.ts → 这里），理由同 status.ts。
  const { enqueueMessage, flushPendingWhenTurnIdle, publishPendingMessages } = await import("../pending-messages.js");
  const merged = await db.update(scheduledMessages)
    .set({ text: sql`replace(${scheduledMessages.text}, ${SEPARATOR}, ${`\n${line}${SEPARATOR}`})` })
    .where(and(
      eq(scheduledMessages.taskId, conversationId), eq(scheduledMessages.origin, BOT_WAKE_ORIGIN),
      eq(scheduledMessages.status, "pending"), isNull(scheduledMessages.deliveringSince),
    ))
    .returning({ id: scheduledMessages.id });
  if (merged.length) publishPendingMessages(conversationId);
  else await enqueueMessage({ taskId: conversationId, text: `${HEADER}\n${line}${SEPARATOR}`, origin: BOT_WAKE_ORIGIN, mode: "queued", ownerUserId: owner });
  // 对话空着就当场送；正在回答的话，这一轮放锁那一刻固定会扫（turn-release.ts）。
  flushPendingWhenTurnIdle(conversationId);
}
