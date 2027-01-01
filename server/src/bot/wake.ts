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
// **送的那一刻再核一遍每件事**：每件回报记着它在系统通知账上的身份（`种类:值`），按同一套判据（system-notify-facts.ts）
// 重算，分三种（`fateOf`）：
//   可送    此刻正该说这件事（审查结论是已经落下的事，只要还是那条结论就照送）；
//   暂缓    还是那一回，只是此刻不该说 —— 已完成 / 失败的任务上续聊或旁路回合在跑、托盘里有话要先送进去，遮住了
//           那一问 / 那次失败 / 那版成果；遮的东西过去了它又是那一回。不送也不作废，留着等（对账见到它又该说时催一把，`owedBotWake`）；
//   作废    明确过去了：答掉了 / 换了一问、重跑了、有了新的一版或新一轮验证、验收了、删了 / 归档了 / 接力出去了、
//           项目 Bot 看不见了。判据都是一去不回的身份（问的代次、失败的身份 failed_at、完成次数、审查链 id），读到一次
//           「不是那一回」就永远不是，所以一次读就能作废，不用跟视图对齐代次。
// 一批里有可送的就送那几件，暂缓的挪到下一条还没送的回报消息上（`carryDeferred`），不跟着这一条一起 sent 掉；一件可送
// 的都没有：有暂缓的就等（pending-delivery-facts.ts），全作废了才取消。
// 能动手的两件还带着那一回的身份，Bot 原样带上，提交时核对（bot/gate.ts）：提问带 questionOccurrence，失败带
// expectedFailure —— 送进对话之后、Bot 动手之前又换了一回，旧动作也落不到新的那一回上。
//
// **消息正文里没有回报的内容**，只有一句占位（BOT_WAKE_PLACEHOLDER）：读托盘的、取消时抄原文的、别的读正文的地方
// 都读不到项目里的东西。内容只在送进对话的那一刻展开，按的是 Bot **这一轮**看得见的项目 —— 跟这一轮的读范围是同一份
// （pending-dispatch.ts 算一次，两边共用），收回之前排下的那几件不送，全都看不见了这条消息就取消。没有逐件行的旧消息
// 一律不送（db/schema-bots.ts 开机作废，送的那一刻也照此判）。
import { and, asc, eq, exists, inArray, isNotNull, isNull } from "drizzle-orm";
import { BOT_WAKE_ORIGIN, BOT_WAKE_PLACEHOLDER } from "@navi/shared/bot";
import { isAcceptedStage, type TaskNotifyKind, type TaskStage } from "@navi/shared";
import { db } from "../db/index.js";
import { botWakeItems, scheduledMessages, tasks } from "../db/schema.js";
import { failureVersionOf } from "../task-result-version.js";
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
  "- 失败的：先用 get_task / read_task_transcript 看原因。明显可修的（环境没起来、网络抖动一类）用 run_task 重派一次（原样带上那一次失败的 expectedFailure），同一条任务最多一次；修不了就告诉用户原因。重派被拒说任务又跑过了，就别再派，等新的回报。",
  "- 提问的：答案在你的记忆或这段对话里写得很清楚，就用 answer_question 代答（原样带上那一问的 questionOccurrence），并在回复里说一声答了什么；拿不准就把问题转给用户，等用户在这里答复后再用 answer_question 送回那条任务。答复被拒说问题已经变了，就别再答，等新的回报。",
  "- 完成、失败、审查结论已经通知过用户一次。你只是复述（包括叫他去验收、去任务里看报告），开口之前先调一次 recap_only，就不会再通知他第二次。只要有一句要他在这里回答、确认、拿主意或者提供东西，就别调。",
  "- 没有值得告诉用户的就不发言。",
].join("\n");
const NOTHING_VISIBLE = "· 这批回报里的事此刻都不用处理了（已经过去了，或所在项目你这一轮看不见）。";

const render = (lines: string[]) => `${HEADER}\n${(lines.length ? lines : [NOTHING_VISIBLE]).join("\n")}\n\n${FOOTER}`;

/** 每一行开头写的是哪种事。`botWakeKinds` 按它从送出去的正文里认回来。 */
const LINE_LABEL: Partial<Record<TaskNotifyKind, string>> = {
  accept: "完成", verify_failed: "完成了但验证没过", failed: "失败", question: "提问", review_passed: "审查结论", review_failed: "审查结论",
};

/** 一条送进对话的回报里说的是哪几种事；不是回报给 null。只分得出行首写着的那几样（审查通过没通过是同一种）。 */
export function botWakeKinds(text: string): TaskNotifyKind[] | null {
  if (!text.startsWith(HEADER)) return null;
  return text.split("\n").flatMap((line) => {
    const label = /^· ([^：]+)：/.exec(line)?.[1];
    const kind = (Object.keys(LINE_LABEL) as TaskNotifyKind[]).find((one) => LINE_LABEL[one] === label);
    return kind ? [kind] : [];
  });
}

function lineOf(view: TaskView, said: Said, target: BotWakeTarget): string {
  const ref = `「${view.task.title || view.task.id}」（项目 ${view.projectName || view.task.projectId}，任务 ${view.task.id}）`;
  const turn = view.turn;
  const head = `· ${LINE_LABEL[said.kind] ?? "审查结论"}：${ref}`;
  switch (said.kind) {
    case "accept": return `${head}，${said.body}。`;
    case "verify_failed": return `${head}。`;
    case "failed": return `${head}。${target.retried ? "这条已经重派过一次，不能再重派。"
      : turn?.kind === "failed" ? `重派时原样带上 expectedFailure: ${turn.generation.replace(/^f:/, "")}` : ""}`;
    case "question": return turn?.kind === "question" ? `${head}\n${turn.items.map((item, at) => {
      const options = item.options?.length ? `（候选：${item.options.join(" / ")}）` : "";
      return `  ${turn.items.length > 1 ? `${at + 1}. ` : "问："}${item.question}${options}`;
    }).join("\n")}\n  代答时原样带上 questionOccurrence: ${turn.generation}` : `${head}\n  ${said.body}`;
    default: return `${head}，${said.body}。`;
  }
}

/**
 * 这一件要叫醒 Bot：在对账的事务里排上回报。返回 Bot 对话的任务 id（提交之后由调用方 `flushBotWakes` 催送），
 * 这一件不归 Bot 管就是 null。
 */
export async function stageBotWake(tx: Tx, view: TaskView, said: Said, identity: string, target: BotWakeTarget | null): Promise<string | null> {
  if (!target || !BOT_WAKE_KINDS.has(said.kind)) return null;
  const { bot } = target;
  await tx.insert(botWakeItems).values({
    id: id(), messageId: await openWakeMessage(tx, bot), botId: bot.id, taskId: view.task.id, projectId: view.task.projectId,
    kind: said.kind, identity, line: lineOf(view, said, target), createdAt: now(),
  });
  return bot.taskId;
}

/**
 * 「还没送出去的那一条」：最早的那条（并发留下的存量多条也只往一条里加），正在送的不碰，没有逐件行的旧消息不碰；
 * 没有就新开一条（在同一个事务里，几件同时回来也只有一条）。
 */
async function openWakeMessage(tx: Tx, bot: Pick<BotRow, "taskId" | "ownerUserId">): Promise<string> {
  const open = (await tx.select({ id: scheduledMessages.id }).from(scheduledMessages).where(and(
    eq(scheduledMessages.taskId, bot.taskId), eq(scheduledMessages.origin, BOT_WAKE_ORIGIN),
    eq(scheduledMessages.status, "pending"), isNull(scheduledMessages.deliveringSince),
    exists(tx.select({ id: botWakeItems.id }).from(botWakeItems).where(eq(botWakeItems.messageId, scheduledMessages.id))),
  )).orderBy(asc(scheduledMessages.createdAt), asc(scheduledMessages.id)).limit(1)).at(0);
  if (open) return open.id;
  const { pendingMessageRow } = await import("../pending-messages.js");
  const messageId = id();
  await tx.insert(scheduledMessages).values({
    ...pendingMessageRow({ taskId: bot.taskId, text: BOT_WAKE_PLACEHOLDER, origin: BOT_WAKE_ORIGIN, mode: "queued", ownerUserId: bot.ownerUserId }),
    id: messageId,
  });
  return messageId;
}

/**
 * 对账见到这件事此刻又该说了、账上却早记过（system-notify.ts 按身份去重，不会再排一遍）：它要是还有一件暂缓着没送的
 * 回报，返回 Bot 对话的任务 id，由调用方催送。
 */
export async function owedBotWake(tx: Tx, target: BotWakeTarget | null, identity: string): Promise<string | null> {
  if (!target) return null;
  const owed = await tx.select({ id: botWakeItems.id }).from(botWakeItems)
    .innerJoin(scheduledMessages, and(eq(scheduledMessages.id, botWakeItems.messageId), eq(scheduledMessages.status, "pending")))
    .where(and(eq(botWakeItems.botId, target.bot.id), eq(botWakeItems.identity, identity))).limit(1);
  return owed.length ? target.bot.taskId : null;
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

type Item = typeof botWakeItems.$inferSelect;
type TaskRow = typeof tasks.$inferSelect;
type Fate = "deliver" | "defer" | "expired";

/** 这条消息上每件回报此刻的去处（见文件头）。Bot 这一轮看不见的项目算作废。 */
async function fatesOf(message: WakeMessage, visible: ReadonlySet<string>): Promise<{ item: Item; fate: Fate }[]> {
  const items = await db.select().from(botWakeItems)
    .where(eq(botWakeItems.messageId, message.id)).orderBy(asc(botWakeItems.createdAt), asc(botWakeItems.id));
  const seen = items.filter((item) => visible.has(item.projectId));
  const live = await liveOf([...new Set(seen.map((item) => item.taskId))]);
  return items.map((item) => ({ item, fate: visible.has(item.projectId) ? fateOf(item, live.get(item.taskId)) : "expired" }));
}

const HISTORY_KINDS = new Set<TaskNotifyKind>(["review_passed", "review_failed"]);

type Live = {
  row: TaskRow | undefined;
  /** 读不清视图 = undefined；任务没了 = null。 */
  view: TaskView | null | undefined;
  /** 此刻账上的每一样（`种类:值` → 此刻要说的那种话，null = 此刻不说）。 */
  said: Map<string, TaskNotifyKind | null>;
  occurrence: string | null;
};

function fateOf(item: Item, live: Live | undefined): Fate {
  const row = live?.row;
  if (!live || !row || !item.identity || live.view === null || row.archived || live.view?.task.handoff?.direction === "out") return "expired";
  // 一去不回的身份先核：不是那一回就作废，不看视图（问题被托盘里要先送的话遮住时视图里没有它，但它还是那一问）。
  if (item.kind === "question" && (!row.question || item.identity !== `turn:question:${live.occurrence}`)) return "expired";
  // 失败：身份换了（重跑掉了、又失败了一次）作废；还是那一次、此刻在上面续聊 / 跑旁路回合（放回的还是它）算被遮住。
  if (item.kind === "failed" && (item.identity !== `turn:failed:f:${failureVersionOf(row)}`
    || (row.status !== "failed" && row.followUpFrom !== "failed" && row.followUpHeldFrom !== "failed"))) return "expired";
  if ((item.kind === "accept" || item.kind === "verify_failed") && isAcceptedStage(row.stage as TaskStage | null)) return "expired";
  // 看不清现状的照送 —— 能动手的那两件提交时还会再核一遍。
  if (live.view === undefined) return "deliver";
  if (!live.said.has(item.identity)) {
    // 提问 / 失败上面已经核过还是那一回，视图里没有 = 此刻被遮住；其余几样账上一直有，没有 = 换了新的一回。
    return item.kind === "question" || item.kind === "failed" ? "defer" : "expired";
  }
  return HISTORY_KINDS.has(item.kind as TaskNotifyKind) || live.said.get(item.identity) === item.kind ? "deliver" : "defer";
}

/** 按系统通知那一套判据重算每个任务此刻的账，外加库里那一行（一去不回的身份从它现算）。 */
async function liveOf(taskIds: string[]): Promise<Map<string, Live>> {
  const out = new Map<string, Live>();
  if (!taskIds.length) return out;
  // 动态引入：那几份在 import 链上回头引着投递判定（pending-delivery-facts.ts → 这里）。
  const [{ viewsOf }, { entriesOf, factsOf }, { questionOccurrenceOf }] = await Promise.all([
    import("../im/attention.js"), import("../system-notify-facts.js"), import("../task-wait-ownership.js"),
  ]);
  const [rows, views, facts] = await Promise.all([
    db.select().from(tasks).where(inArray(tasks.id, taskIds)), viewsOf(taskIds), factsOf(taskIds),
  ]);
  for (const taskId of taskIds) {
    const row = rows.find((candidate) => candidate.id === taskId);
    const view = views.has(taskId) ? views.get(taskId) ?? null : undefined;
    const fact = facts.get(taskId);
    const entries = view && fact ? await entriesOf(view, fact) : [];
    out.set(taskId, {
      row, view: view && !fact ? null : view,
      said: new Map(entries.map((entry) => [`${entry.kind}:${entry.value}`, entry.said?.kind ?? null])),
      occurrence: row?.question ? questionOccurrenceOf(row) : null,
    });
  }
  return out;
}

/**
 * 投递用的正文：按给定的可见项目展开可送的那几件；暂缓的挪到下一条还没送的回报消息上，不跟着这一条 sent 掉。
 * 不是回报消息给 null（照原文送）。
 */
export async function botWakeDeliveryText(message: WakeMessage, visible: ReadonlySet<string>): Promise<string | null> {
  if (message.origin !== BOT_WAKE_ORIGIN) return null;
  const fates = await fatesOf(message, visible);
  await carryDeferred(message, fates.filter(({ fate }) => fate === "defer").map(({ item }) => item.id));
  return render(fates.filter(({ fate }) => fate === "deliver").map(({ item }) => item.line));
}

async function carryDeferred(message: WakeMessage, itemIds: string[]): Promise<void> {
  const bot = itemIds.length ? await botOfTask(message.taskId) : null;
  if (!bot) return;
  // 只在这一条真被领去送（带着投递租约）时挪：别处只是展开看看不动它。带着租约 openWakeMessage 也不会挑回它自己。
  const moved = await db.transaction(async (tx) => {
    const claimed = await tx.select({ id: scheduledMessages.id }).from(scheduledMessages)
      .where(and(eq(scheduledMessages.id, message.id), isNotNull(scheduledMessages.deliveringSince)));
    if (!claimed.length) return false;
    const target = await openWakeMessage(tx, bot);
    await tx.update(botWakeItems).set({ messageId: target })
      .where(and(inArray(botWakeItems.id, itemIds), eq(botWakeItems.messageId, message.id)));
    return true;
  });
  if (!moved) return;
  const { publishPendingMessages } = await import("../pending-messages.js");
  publishPendingMessages(bot.taskId);
}

/**
 * 投递判定用：这条回报此刻怎么办。deliver = 有可送的；defer = 一件可送的都没有、但有暂缓的（等）；expired = 全作废了
 * （取消；没有逐件行的旧消息也算）。不是回报消息给 null。
 */
export async function botWakeFate(message: WakeMessage): Promise<Fate | null> {
  const visible = await botWakeScope([message]);
  if (visible === null) return null;
  const fates = (await fatesOf(message, visible)).map(({ fate }) => fate);
  return fates.includes("deliver") ? "deliver" : fates.includes("defer") ? "defer" : "expired";
}

/** 删 Bot 时一起删。 */
export async function deleteBotWakes(botId: string): Promise<void> {
  await db.delete(botWakeItems).where(eq(botWakeItems.botId, botId));
}
