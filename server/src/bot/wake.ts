// 派出的任务完成、失败、提问时叫醒派它的 Bot（docs/bots.md §4）。
//
// **挂在系统通知的对账上（system-notify.ts），不挂在某一个结算出口上。** 那一层回答的正是「这个任务此刻要人做哪件事、
// 是不是新的一回」（im/attention.ts + system-notify-facts.ts），已经把容易说错的情形挡掉了：
//   · 任务怎么失败的都一样 —— 回合结算、起跑就失败、续跑起不来、重启后收拾出来的中断，只看落下来的状态；
//   · 「完成」= 停到了等验收上：预约的审查还没给结论时不说，审查通过 / 没通过跟着说（不是执行回合一交卷就提醒验收）；
//   · 提问认的是任务上挂着的那一问，审查者在旁路回合里问的也算；回合还在结算、托盘里排着马上要送进去的答复时不说；
//   · 每件事有自己的身份，账记在 im_outcomes：重复对账、重启都不会说第二遍，重启期间发生的照样补上。
// 叫醒这一笔跟那本账**同一个事务**落库（`stageBotWake`），账记上了回报就一定排上了。
//
// 送达走 Bot 对话的待发送托盘（origin = BOT_WAKE_ORIGIN）：忙时排队、暂停时按住、用户的话排在前面，都是那一套现成的。
// 一件回报一行（bot_wake_items），同一批还没送出去的挂在同一条消息上，一次唤醒看完；挑「那一条」和追加在同一个事务里，
// 几件同时回来也只有一条。
//
// 项目可见性按「此刻」算，两处都算：排的时候 Bot 已经看不见那个项目就不排、不记账；送的那一刻再按当时的可见项目重拼正文，
// 收回之前排下的那几件不送（全都看不见了这条消息就取消，pending-delivery-facts.ts）。派活关系只说明过去是它派的。
import { and, asc, eq, isNull } from "drizzle-orm";
import { BOT_WAKE_ORIGIN } from "@navi/shared/bot";
import { db } from "../db/index.js";
import { botWakeItems, scheduledMessages } from "../db/schema.js";
import type { TaskView, Turn } from "../im/attention.js";
import { acceptSubtitle } from "../im/cards.js";
import { id, now } from "../util.js";
import { botById, botOfTask, type BotRow } from "./registry.js";
import { botVisibleProjectIds } from "./scope.js";
import { recordBotLedger, retriedTimes } from "./ledger.js";

type Tx = Pick<typeof db, "select" | "insert" | "update">;

/** 对账在事务外先读好的那几样（事务里只能用事务那条连接，见 system-notify.ts `attempt`）。null = 不叫谁。 */
export interface BotWakeTarget {
  bot: BotRow;
  retried: number;
}

export async function botWakeTarget(view: TaskView): Promise<BotWakeTarget | null> {
  const bot = await botOfTask(view.task.dispatchedBy);
  if (!bot || !(await botVisibleProjectIds(bot)).has(view.task.projectId)) return null;
  return { bot, retried: view.turn?.kind === "failed" ? await retriedTimes(view.task.id) : 0 };
}

const HEADER = "【派出的任务有了结果】这条是 Navi 自动送来的，不是用户说的话。";
const FOOTER = [
  "怎么处理：",
  "- 完成的：用一两句话告诉用户结果，提醒他去验收。验收、合并、推送都是用户的，你做不了。",
  "- 失败的：先用 get_task / read_task_transcript 看原因。明显可修的（环境没起来、网络抖动一类）用 run_task 重派一次，同一条任务最多一次；修不了就告诉用户原因。",
  "- 提问的：答案在你的记忆或这段对话里写得很清楚，就用 answer_question 代答，并在回复里说一声答了什么；拿不准就把问题转给用户，等用户在这里答复后再用 answer_question 送回那条任务。",
  "- 没有值得告诉用户的就不发言。",
].join("\n");

const render = (lines: string[]) => `${HEADER}\n${lines.join("\n")}\n\n${FOOTER}`;

function lineOf(view: TaskView, turn: Turn, target: BotWakeTarget): string | null {
  const ref = `「${view.task.title || view.task.id}」（项目 ${view.projectName || view.task.projectId}，任务 ${view.task.id}）`;
  switch (turn.kind) {
    case "accept": return `· 完成：${ref}，${acceptSubtitle(turn)}。`;
    case "failed": return `· 失败：${ref}。${target.retried ? "这条已经重派过一次，不能再重派。" : ""}`;
    case "question": return `· 提问：${ref}\n${turn.items.map((item, at) => {
      const options = item.options?.length ? `（候选：${item.options.join(" / ")}）` : "";
      return `  ${turn.items.length > 1 ? `${at + 1}. ` : "问："}${item.question}${options}`;
    }).join("\n")}`;
    default: return null;
  }
}

const LEDGER_KIND = { accept: "done", failed: "failed", question: "question" } as const;

/**
 * 这一件要叫醒 Bot：在对账的事务里排上回报、记账。返回 Bot 对话的任务 id（提交之后由调用方 `flushBotWakes` 催送），
 * 这一件不归 Bot 管就是 null。
 */
export async function stageBotWake(tx: Tx, view: TaskView, target: BotWakeTarget | null): Promise<string | null> {
  const turn = view.turn;
  if (!target || !turn || !(turn.kind in LEDGER_KIND)) return null;
  const line = lineOf(view, turn, target);
  if (!line) return null;
  const { bot } = target;
  const at = now();
  // 挑「还没送出去的那一条」：最早的那条（并发留下的存量多条也只往一条里加），正在送的不碰。
  const open = (await tx.select({ id: scheduledMessages.id }).from(scheduledMessages).where(and(
    eq(scheduledMessages.taskId, bot.taskId), eq(scheduledMessages.origin, BOT_WAKE_ORIGIN),
    eq(scheduledMessages.status, "pending"), isNull(scheduledMessages.deliveringSince),
  )).orderBy(asc(scheduledMessages.createdAt), asc(scheduledMessages.id)).limit(1)).at(0);
  const { pendingMessageRow } = await import("../pending-messages.js");
  const messageId = open?.id ?? id();
  await tx.insert(botWakeItems).values({
    id: id(), messageId, botId: bot.id, taskId: view.task.id, projectId: view.task.projectId, kind: turn.kind, line, createdAt: at,
  });
  const lines = (await tx.select({ line: botWakeItems.line }).from(botWakeItems)
    .where(eq(botWakeItems.messageId, messageId)).orderBy(asc(botWakeItems.createdAt), asc(botWakeItems.id))).map((row) => row.line);
  if (open) await tx.update(scheduledMessages).set({ text: render(lines) }).where(eq(scheduledMessages.id, open.id));
  else await tx.insert(scheduledMessages).values({
    ...pendingMessageRow({ taskId: bot.taskId, text: render(lines), origin: BOT_WAKE_ORIGIN, mode: "queued", ownerUserId: bot.ownerUserId }),
    id: messageId,
  });
  const title = view.task.title || view.task.id;
  await recordBotLedger({
    botId: bot.id, kind: LEDGER_KIND[turn.kind as keyof typeof LEDGER_KIND], taskId: view.task.id, projectId: view.task.projectId, at,
    summary: turn.kind === "question" ? `「${title}」提问：${turn.items.map((item) => item.question).join("；")}`
      : turn.kind === "accept" ? `「${title}」完成，${acceptSubtitle(turn)}` : `「${title}」失败`,
  }, tx);
  return bot.taskId;
}

/** 提交之后：托盘重拉，对话空着就当场送（在答的话，这一轮放锁那一刻固定会扫，turn-release.ts）。 */
export async function flushBotWakes(conversations: Iterable<string>): Promise<void> {
  const { flushPendingWhenTurnIdle, publishPendingMessages } = await import("../pending-messages.js");
  for (const conversation of new Set(conversations)) {
    publishPendingMessages(conversation);
    flushPendingWhenTurnIdle(conversation);
  }
}

/** 送的那一刻：只留 Bot 此刻还看得见的项目上的那几件。不是回报消息给 null；一件都不剩给空数组。 */
async function visibleLines(message: { id: string; taskId: string; origin: string | null }): Promise<string[] | null> {
  if (message.origin !== BOT_WAKE_ORIGIN) return null;
  const bot = await botOfTask(message.taskId);
  const items = await db.select().from(botWakeItems)
    .where(eq(botWakeItems.messageId, message.id)).orderBy(asc(botWakeItems.createdAt), asc(botWakeItems.id));
  if (!bot || !items.length) return bot ? null : [];
  const visible = await botVisibleProjectIds((await botById(bot.id)) ?? bot);
  return items.filter((item) => visible.has(item.projectId)).map((item) => item.line);
}

/** 投递判定用：这条回报里的项目 Bot 一个都看不见了（该取消）。 */
export async function botWakeAllHidden(message: { id: string; taskId: string; origin: string | null }): Promise<boolean> {
  const lines = await visibleLines(message);
  return lines !== null && lines.length === 0;
}

/** 投递用的正文：按此刻的可见项目重拼。不是回报消息给 null（照原文送）。 */
export async function botWakeDeliveryText(message: { id: string; taskId: string; origin: string | null }): Promise<string | null> {
  const lines = await visibleLines(message);
  return lines === null ? null : render(lines);
}

/** 删 Bot 时一起删。 */
export async function deleteBotWakes(botId: string): Promise<void> {
  await db.delete(botWakeItems).where(eq(botWakeItems.botId, botId));
}
