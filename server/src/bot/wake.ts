// 派出的任务有了结果时叫醒派它的 Bot（docs/bots.md §4）：完成（停到等验收上）、验证没过、失败、提问、审查落下最终结论。
//
// **挂在系统通知的对账上（system-notify.ts），不挂在某一个结算出口上。** 那一层回答的正是「这件事要不要人管、是不是
// 新的一回」（im/attention.ts + system-notify-facts.ts），已经把容易说错的情形挡掉了：
//   · 任务怎么失败的都一样 —— 回合结算、起跑就失败、续跑起不来、重启后收拾出来的中断，只看落下来的状态；
//   · 「完成」= 停到了等验收上：预约的审查还没给结论时不说，审查通过 / 没通过跟着说；
//   · 审查结论认它自己的身份，不看任务此刻停在哪：暂停着、失败着的任务上派的审，落下结论也说；
//   · 提问认的是任务上挂着的那一问，审查者在旁路回合里问的也算；
//   · 每件事有自己的身份，账记在 im_outcomes：重复对账、重启都不会说第二遍，重启期间发生的照样补上。
// 用户先一步处理掉了（验收了、归档了、重跑了）就不再叫 —— 提醒可以省。账本不归这里：事情落库的那一笔里由库自己记
// （db/schema-bots.ts 的触发器），叫不叫 Bot 都照记。
//
// 送达走 Bot 对话的待发送托盘（origin = BOT_WAKE_ORIGIN）：忙时排队、暂停时按住、用户的话排在前面，都是那一套现成的。
// 一件回报一行（bot_wake_items），同一批还没送出去的挂在同一条消息上，一次唤醒看完；挑「那一条」和追加在同一个事务里，
// 几件同时回来也只有一条。
//
// **消息正文里没有回报的内容**，只有一句占位（BOT_WAKE_PLACEHOLDER）：读托盘的、取消时抄原文的、别的读正文的地方
// 都读不到项目里的东西。内容只在送进对话的那一刻展开，按的是 Bot **这一轮**看得见的项目 —— 跟这一轮的读范围是同一份
// （pending-dispatch.ts 算一次，两边共用），收回之前排下的那几件不送，全都看不见了这条消息就取消。没有逐件行的旧消息
// 一律不送（db/schema-bots.ts 开机作废，送的那一刻也照此判）。
import { and, asc, eq, exists, isNull } from "drizzle-orm";
import { BOT_WAKE_ORIGIN, BOT_WAKE_PLACEHOLDER } from "@navi/shared/bot";
import type { TaskNotifyKind } from "@navi/shared";
import { db } from "../db/index.js";
import { botWakeItems, scheduledMessages } from "../db/schema.js";
import type { TaskView } from "../im/attention.js";
import { id, now } from "../util.js";
import { botById, botOfTask, type BotRow } from "./registry.js";
import { botVisibleProjectIds } from "./scope.js";
import { retriedTimes } from "./ledger.js";

type Tx = Pick<typeof db, "select" | "insert" | "update">;
type Said = { kind: TaskNotifyKind; body: string };
type WakeMessage = { id: string; taskId: string; origin: string | null };

/** 要叫醒 Bot 的那几种（系统通知说的话里）。 */
export const BOT_WAKE_KINDS = new Set<TaskNotifyKind>(["accept", "verify_failed", "failed", "question", "review_passed", "review_failed"]);

/** 对账在事务外先读好的那几样（事务里只能用事务那条连接，见 system-notify.ts `attempt`）。null = 不叫谁。 */
export interface BotWakeTarget {
  bot: BotRow;
  retried: number;
}

/** 这个任务是哪个 Bot 派的、Bot 此刻还看不看得见它的项目（看不见就不排）。 */
export async function botWakeTarget(view: TaskView): Promise<BotWakeTarget | null> {
  const bot = await botOfTask(view.task.dispatchedBy);
  if (!bot || !(await botVisibleProjectIds(bot)).has(view.task.projectId)) return null;
  return { bot, retried: view.task.status === "failed" ? await retriedTimes(view.task.id) : 0 };
}

const HEADER = "【派出的任务有了结果】这条是 Navi 自动送来的，不是用户说的话。";
const FOOTER = [
  "怎么处理：",
  "- 完成的：用一两句话告诉用户结果，提醒他去验收。验收、合并、推送都是用户的，你做不了。",
  "- 审查有了结论、验证没过的：一两句告诉用户结论，没通过的提醒他去任务里看报告决定怎么办。",
  "- 失败的：先用 get_task / read_task_transcript 看原因。明显可修的（环境没起来、网络抖动一类）用 run_task 重派一次，同一条任务最多一次；修不了就告诉用户原因。",
  "- 提问的：答案在你的记忆或这段对话里写得很清楚，就用 answer_question 代答，并在回复里说一声答了什么；拿不准就把问题转给用户，等用户在这里答复后再用 answer_question 送回那条任务。",
  "- 没有值得告诉用户的就不发言。",
].join("\n");
const NOTHING_VISIBLE = "· 这批回报涉及的项目你这一轮已经看不见了，不用处理。";

const render = (lines: string[]) => `${HEADER}\n${(lines.length ? lines : [NOTHING_VISIBLE]).join("\n")}\n\n${FOOTER}`;

function lineOf(view: TaskView, said: Said, target: BotWakeTarget): string {
  const ref = `「${view.task.title || view.task.id}」（项目 ${view.projectName || view.task.projectId}，任务 ${view.task.id}）`;
  const turn = view.turn;
  switch (said.kind) {
    case "accept": return `· 完成：${ref}，${said.body}。`;
    case "verify_failed": return `· 完成了但验证没过：${ref}。`;
    case "failed": return `· 失败：${ref}。${target.retried ? "这条已经重派过一次，不能再重派。" : ""}`;
    case "question": return turn?.kind === "question" ? `· 提问：${ref}\n${turn.items.map((item, at) => {
      const options = item.options?.length ? `（候选：${item.options.join(" / ")}）` : "";
      return `  ${turn.items.length > 1 ? `${at + 1}. ` : "问："}${item.question}${options}`;
    }).join("\n")}` : `· 提问：${ref}\n  ${said.body}`;
    default: return `· 审查结论：${ref}，${said.body}。`;
  }
}

/**
 * 这一件要叫醒 Bot：在对账的事务里排上回报。返回 Bot 对话的任务 id（提交之后由调用方 `flushBotWakes` 催送），
 * 这一件不归 Bot 管就是 null。
 */
export async function stageBotWake(tx: Tx, view: TaskView, said: Said, target: BotWakeTarget | null): Promise<string | null> {
  if (!target || !BOT_WAKE_KINDS.has(said.kind)) return null;
  const { bot } = target;
  // 挑「还没送出去的那一条」：最早的那条（并发留下的存量多条也只往一条里加），正在送的不碰，没有逐件行的旧消息不碰。
  const open = (await tx.select({ id: scheduledMessages.id }).from(scheduledMessages).where(and(
    eq(scheduledMessages.taskId, bot.taskId), eq(scheduledMessages.origin, BOT_WAKE_ORIGIN),
    eq(scheduledMessages.status, "pending"), isNull(scheduledMessages.deliveringSince),
    exists(tx.select({ id: botWakeItems.id }).from(botWakeItems).where(eq(botWakeItems.messageId, scheduledMessages.id))),
  )).orderBy(asc(scheduledMessages.createdAt), asc(scheduledMessages.id)).limit(1)).at(0);
  const messageId = open?.id ?? id();
  await tx.insert(botWakeItems).values({
    id: id(), messageId, botId: bot.id, taskId: view.task.id, projectId: view.task.projectId, kind: said.kind,
    line: lineOf(view, said, target), createdAt: now(),
  });
  if (!open) {
    const { pendingMessageRow } = await import("../pending-messages.js");
    await tx.insert(scheduledMessages).values({
      ...pendingMessageRow({ taskId: bot.taskId, text: BOT_WAKE_PLACEHOLDER, origin: BOT_WAKE_ORIGIN, mode: "queued", ownerUserId: bot.ownerUserId }),
      id: messageId,
    });
  }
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

/**
 * 送的这一批里有回报：现在算一次 Bot 看得见的项目，展开正文和这一轮的读范围都用它（pending-dispatch.ts）。
 * 没有回报给 null（照常）；Bot 已经不在了给空集合（什么都不展开）。
 */
export async function botWakeScope(messages: WakeMessage[]): Promise<Set<string> | null> {
  const wake = messages.find((message) => message.origin === BOT_WAKE_ORIGIN);
  if (!wake) return null;
  const bot = await botOfTask(wake.taskId);
  return bot ? botVisibleProjectIds((await botById(bot.id)) ?? bot) : new Set();
}

async function visibleLines(message: WakeMessage, visible: ReadonlySet<string>): Promise<string[]> {
  const items = await db.select().from(botWakeItems)
    .where(eq(botWakeItems.messageId, message.id)).orderBy(asc(botWakeItems.createdAt), asc(botWakeItems.id));
  return items.filter((item) => visible.has(item.projectId)).map((item) => item.line);
}

/** 投递用的正文：按给定的可见项目展开。不是回报消息给 null（照原文送）。 */
export async function botWakeDeliveryText(message: WakeMessage, visible: ReadonlySet<string>): Promise<string | null> {
  return message.origin === BOT_WAKE_ORIGIN ? render(await visibleLines(message, visible)) : null;
}

/** 投递判定用：这条回报里一件 Bot 此刻看得见的都没有（该取消；没有逐件行的旧消息也算）。 */
export async function botWakeAllHidden(message: WakeMessage): Promise<boolean> {
  const visible = await botWakeScope([message]);
  return visible !== null && (await visibleLines(message, visible)).length === 0;
}

/** 删 Bot 时一起删。 */
export async function deleteBotWakes(botId: string): Promise<void> {
  await db.delete(botWakeItems).where(eq(botWakeItems.botId, botId));
}
