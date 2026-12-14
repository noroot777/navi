// Bot 的定时（docs/bots.md §5）：Bot 用工具给自己建、改、删，到点把那句指令作为一条消息送进它的对话。
//
// **复用现有两套，不另起机器**：
//   · 存在 `schedules` 表里、跟任务的「到点重跑」同一个 30 秒 tick（schedules.ts）；`message` 非空的行就是这种，
//     task_id = Bot 对话那条任务，一个 Bot 可以有好几条。任务那套「一个任务一条」的接口只认 message 为空的行。
//   · 到点不直接起回合，而是往对话的待发送托盘里落一条消息（origin = bot-schedule:<id>，mode = timed，sendAt = 原定
//     那一刻）。于是 Bot 在答时等这一轮结束、用户的话排在它前面、Bot 暂停时等着恢复，都是那一套现成的
//     （pending-verdict.ts `botAutoWake`、pending-monitor-batch.ts 的排序）；投递时标成系统代写，会话里记下是哪条
//     定时、原定哪一刻（ConvSeg.botSchedule，前端画时钟标记）；写成 sent 的那一笔由库记账（schema-bots.ts 触发器）。
//
// 暂停的 Bot 不触发：tick 跳过、不消费这一班 —— 周期的那一班就过去了（不补跑），一次性的等恢复之后照送（正文里写着
// 原定时刻）。
//
// **配置代次（schedules.revision）**：改时间、改指令、暂停 / 恢复各加一，到点触发不加。落下的消息带着落下时的代次
// （origin），三处按它核，任何一处读到的是旧配置都落不下、送不出：
//   · 触发：在事务里重读那一行和 Bot 的暂停，按读到的这一份判到没到点，消费按 id + 代次 + last_run_at 比对着写 ——
//     tick 先读了行、接口抢先改了配置，旧那一行落不下消息，也消费不掉新配置的班次；
//   · 改配置：加代次和撤回还没送的那几条在同一笔事务里（撤回的时间线说明在提交之后补）；
//   · 送进对话：投递判定和真起回合之前那道闸都核一遍（`botScheduleStale`）—— 正在送、躲过了撤回的那一条，或者
//     进程死在两步之间留下的，也在这里拦下。
// 所以「改了的定时，还没送的那一次不送了」—— 包括只改了指令：送出去的永远是此刻这份配置的那一句。
//
// 一次性的 fire 之后 enabled = false、last_run_at 记下那一刻（跟任务的定时同一个口径），改时间就重新排上。
import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { cronMatches, nextCronRun } from "@navi/shared/cron";
import {
  BOT_SCHEDULE_MAX, BOT_SCHEDULE_TASK_LABEL, botScheduleMessageError, botScheduleOrigin, botScheduleOriginOf, botScheduleTimingError,
  type BotSchedule, type BotScheduleInput, type BotSchedulePatch,
} from "@navi/shared/bot-schedule";
import { db } from "../db/index.js";
import { bots, scheduledMessages, schedules } from "../db/schema.js";
import { bus } from "../bus.js";
import { id, now } from "../util.js";
import type { BotRow } from "./registry.js";

type Row = typeof schedules.$inferSelect;
type Tx = Pick<typeof db, "select" | "update" | "insert">;
type MessageRow = typeof scheduledMessages.$inferSelect;

export class BotScheduleError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 = 400) {
    super(message);
  }
}

const ofBot = (bot: Pick<BotRow, "taskId">) => and(eq(schedules.taskId, bot.taskId), isNotNull(schedules.message));

export function botScheduleView(bot: Pick<BotRow, "id">, row: Row, at = new Date()): BotSchedule {
  return {
    id: row.id, botId: bot.id, kind: row.kind === "once" ? "once" : "cron", at: row.at, cron: row.cron, message: row.message ?? "",
    enabled: row.enabled, lastRunAt: row.lastRunAt, nextRunAt: nextRunOf(row, at), createdAt: row.createdAt,
  };
}

function nextRunOf(row: Row, at: Date): string | null {
  if (!row.enabled) return null;
  if (row.kind === "once") return row.lastRunAt ? null : row.at;
  return row.cron ? nextCronRun(row.cron, at)?.toISOString() ?? null : null;
}

/** 定时变了：开着的定时面板按它重拉（只发信号，taskId 让它按 Bot 私有过滤）。 */
function publishSchedules(bot: Pick<BotRow, "id" | "taskId">): void {
  bus.publish({ type: "bot.schedules", taskId: bot.taskId, botId: bot.id });
}

export async function listBotSchedules(bot: Pick<BotRow, "id" | "taskId">): Promise<BotSchedule[]> {
  const rows = await db.select().from(schedules).where(ofBot(bot)).orderBy(asc(schedules.createdAt), asc(schedules.id));
  const at = new Date();
  return rows.map((row) => botScheduleView(bot, row, at));
}

async function rowOf(bot: Pick<BotRow, "taskId">, scheduleId: string): Promise<Row> {
  const row = (await db.select().from(schedules).where(and(ofBot(bot), eq(schedules.id, scheduleId)))).at(0);
  if (!row) throw new BotScheduleError("没有这条定时", 404);
  return row;
}

/** 时间这一半落库的样子：一次性只留 at（统一成 ISO），周期只留 cron。 */
function timingOf(input: { kind?: unknown; at?: unknown; cron?: unknown }): Pick<Row, "kind" | "at" | "cron"> {
  const wrong = botScheduleTimingError(input, Date.now());
  if (wrong) throw new BotScheduleError(wrong);
  return input.kind === "once"
    ? { kind: "once", at: new Date(input.at as string).toISOString(), cron: null }
    : { kind: "cron", at: null, cron: (input.cron as string).trim().split(/\s+/).join(" ") };
}

function messageOf(message: unknown): string {
  const wrong = botScheduleMessageError(message);
  if (wrong) throw new BotScheduleError(wrong);
  return (message as string).trim();
}

export async function createBotSchedule(bot: BotRow, input: BotScheduleInput): Promise<BotSchedule> {
  const message = messageOf(input?.message);
  const timing = timingOf(input);
  const row: Row = {
    id: id(), taskId: bot.taskId, ...timing, enabled: true, lastRunAt: null, revision: 0,
    // 到点落下的那条消息按主人跑（同 Bot 对话上的别的系统唤醒）；主人被停用时按这一列一并暂停（auth/user-routes.ts）。
    ownerUserId: bot.ownerUserId, message, createdAt: now(),
  };
  // 数和写在同一笔里：一轮里并发建几条也越不过上限。
  await db.transaction(async (tx) => {
    const [{ count }] = await tx.select({ count: sql<number>`count(*)` }).from(schedules).where(ofBot(bot));
    if (Number(count) >= BOT_SCHEDULE_MAX) throw new BotScheduleError(`定时最多 ${BOT_SCHEDULE_MAX} 条，先删掉用不着的`, 409);
    await tx.insert(schedules).values(row);
  });
  publishSchedules(bot);
  return botScheduleView(bot, row);
}

/**
 * 改一条。给了 kind / at / cron 而且跟现在的不一样 = 改时间：照新的重新排上（跑过的一次性也一样），没说 enabled 就当恢复。
 * 只给 enabled = 暂停 / 恢复：跑过的一次性恢复不了（先改时间），时间已经过了的一次性也不行（恢复了会当场送）。
 *
 * **只有配置真变了才算改**：在同一笔事务里拿此刻那一行跟改完的样子逐列比，一列都没变（重复启用、原样再存一遍指令或
 * 时间）就什么都不写 —— 不加代次、不撤回已经落下等着送的那一次、不清跑过的记录。代次是「这一次的配置还是不是那一份」
 * 的身份，相同的配置换一个身份，等于把已经消费掉的那一班作废，又不会重新落下，那一次提醒就丢了。
 */
export async function updateBotSchedule(bot: BotRow, scheduleId: string, patch: BotSchedulePatch): Promise<BotSchedule> {
  if (!patch || typeof patch !== "object") throw new BotScheduleError("请求体要是 JSON 对象");
  if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") throw new BotScheduleError("enabled 只能是 true 或 false");
  const { row, withdrawn, reason } = await db.transaction(async (tx) => {
    const row = (await tx.select().from(schedules).where(and(ofBot(bot), eq(schedules.id, scheduleId)))).at(0);
    if (!row) throw new BotScheduleError("没有这条定时", 404);
    const set = changesOf(row, patch);
    if (!Object.keys(set).length) return { row, withdrawn: [], reason: null };
    // 代次在库里加，不按上面读到的那一份算：两次修改撞在一起也各加一次。
    const [updated] = await tx.update(schedules).set({ ...set, revision: sql`${schedules.revision} + 1` })
      .where(eq(schedules.id, row.id)).returning();
    const reason = set.enabled === false ? "定时已暂停" : "kind" in set || "at" in set || "cron" in set ? "定时改了时间" : "定时改了";
    return { row: updated ?? row, withdrawn: await withdrawFired(tx, bot, row.id), reason };
  });
  if (reason) {
    publishSchedules(bot);
    await noteWithdrawn(withdrawn, reason);
  }
  return botScheduleView(bot, row);
}

/** 给的时间跟这一行现在的是不是同一个（一次性比时刻，周期比归一后的写法）。 */
function sameTiming(row: Row, timing: { kind: unknown; at: unknown; cron: unknown }): boolean {
  if (timing.kind !== row.kind) return false;
  if (row.kind === "once") return typeof timing.at === "string" && !!row.at && Date.parse(timing.at) === Date.parse(row.at);
  return typeof timing.cron === "string" && timing.cron.trim().split(/\s+/).join(" ") === row.cron;
}

/** 这次修改落到这一行上真正变了的那几列（没变的不出现；一列都没变给空对象）。 */
function changesOf(row: Row, patch: BotSchedulePatch): Partial<Row> {
  const next: Partial<Row> = {};
  if (patch.message !== undefined) next.message = messageOf(patch.message);
  let retimed = false;
  if (patch.kind !== undefined || patch.at !== undefined || patch.cron !== undefined) {
    const kind = patch.kind ?? row.kind;
    const timing = { kind, at: patch.at ?? (kind === row.kind ? row.at : undefined), cron: patch.cron ?? (kind === row.kind ? row.cron : undefined) };
    // 原样再给一遍现在的时间不算改时间：不按新排期校验（跑过的一次性，原时间早就过了）、不清跑过的记录（这一分钟已经跑过的
    // 那一班不能再跑一次）、也不顺带恢复。时间真换了才重新排上。
    if (!sameTiming(row, timing)) {
      Object.assign(next, timingOf(timing), { lastRunAt: null });
      next.enabled = patch.enabled ?? true;
      retimed = true;
    }
  }
  if (!retimed && patch.enabled !== undefined) {
    if (patch.enabled && !row.enabled && row.kind === "once") {
      if (row.lastRunAt) throw new BotScheduleError("这条一次性定时已经跑过了，要再跑就改一个新时间", 409);
      const wrong = botScheduleTimingError(row, Date.now());
      if (wrong) throw new BotScheduleError(wrong, 409);
    }
    next.enabled = patch.enabled;
  }
  return Object.fromEntries(Object.entries(next).filter(([key, value]) => row[key as keyof Row] !== value)) as Partial<Row>;
}

export async function deleteBotSchedule(bot: BotRow, scheduleId: string): Promise<void> {
  const row = await rowOf(bot, scheduleId);
  const withdrawn = await db.transaction(async (tx) => {
    await tx.delete(schedules).where(eq(schedules.id, row.id));
    return withdrawFired(tx, bot, row.id);
  });
  publishSchedules(bot);
  await noteWithdrawn(withdrawn, "定时已删除");
}

/**
 * 这条定时到点落下、还没送进对话（没在送）的那几条，在改配置的同一笔事务里撤回。正在送的那条不碰 —— 它真起回合之前
 * 那道闸会按代次拦下（`botScheduleStale`）。
 */
async function withdrawFired(tx: Pick<typeof db, "update">, bot: Pick<BotRow, "taskId">, scheduleId: string): Promise<MessageRow[]> {
  // 按前缀比，不用 LIKE：id 里可能有 `_`，那在 LIKE 里是通配。
  const prefix = botScheduleOrigin(scheduleId, 0).replace(/\d+$/, "");
  return tx.update(scheduledMessages).set({ status: "canceled", sentAt: null }).where(and(
    eq(scheduledMessages.taskId, bot.taskId), sql`substr(${scheduledMessages.origin}, 1, ${prefix.length}) = ${prefix}`,
    eq(scheduledMessages.status, "pending"), isNull(scheduledMessages.deliveringSince),
  )).returning();
}

/** 提交之后：托盘重拉、时间线留一句（cancelPendingMessage 对已经取消的行再写一遍状态是空转）。 */
async function noteWithdrawn(messages: MessageRow[], reason: string): Promise<void> {
  if (!messages.length) return;
  const { cancelPendingMessage } = await import("../pending-messages.js");
  for (const message of messages) await cancelPendingMessage(message, reason);
}

/**
 * 定时落下的这条消息此刻还该不该送：那条定时删了、或者配置代次变了（改时间、改指令、暂停），给不送的原因；还该送、
 * 或者不是定时落下的消息给 null。投递判定（pending-delivery-facts.ts）和真起回合之前的闸（pending-verdict.ts）都问它。
 */
export async function botScheduleStale(origin: string | null | undefined): Promise<string | null> {
  const from = botScheduleOriginOf(origin);
  if (!from) return null;
  const row = (await db.select({ revision: schedules.revision }).from(schedules).where(eq(schedules.id, from.scheduleId))).at(0);
  if (!row) return "定时已删除";
  return row.revision === from.revision ? null : "定时之后改过（改时间、改指令或暂停），这一次不送";
}

const sameMinute = (iso: string, at: Date) => {
  const a = new Date(iso);
  return a.getFullYear() === at.getFullYear() && a.getMonth() === at.getMonth() && a.getDate() === at.getDate()
    && a.getHours() === at.getHours() && a.getMinutes() === at.getMinutes();
};

/** 这一班原定哪一刻；还没到（或这一分钟已经跑过）给 null。 */
function dueAt(row: Row, at: Date): string | null {
  if (row.kind === "once") return row.at && !row.lastRunAt && new Date(row.at) <= at ? row.at : null;
  if (!row.cron || !cronMatches(row.cron, at) || (row.lastRunAt && sameMinute(row.lastRunAt, at))) return null;
  const minute = new Date(at);
  minute.setSeconds(0, 0);
  return minute.toISOString();
}

/**
 * tick 里的一行（schedules.ts）：到点了就往对话的托盘里落那条消息，跟消费这一班在同一笔事务里 —— 两个 tick 撞上、
 * 进程死在中间，都不会一班落两条或者消费了却没落。`seen` 只是 tick 扫到的那一份：事务里重读那一行和 Bot 的暂停，
 * 按读到的这一份判到没到点、拼正文，消费按 id + 代次 + last_run_at 比对着写（文件头「配置代次」）。
 * Bot 暂停、Bot 不在了不消费，下一个 tick 再看。
 */
export async function fireBotSchedule(seen: Row, at: Date): Promise<void> {
  if (!dueAt(seen, at)) return;
  const { pendingMessageRow, publishPendingMessages, flushPendingWhenTurnIdle } = await import("../pending-messages.js");
  const conversation = await db.transaction(async (tx: Tx) => {
    const row = (await tx.select().from(schedules).where(and(eq(schedules.id, seen.id), isNotNull(schedules.message)))).at(0);
    const plannedAt = row && row.enabled ? dueAt(row, at) : null;
    if (!row || !plannedAt) return null;
    const bot = (await tx.select().from(bots).where(eq(bots.taskId, row.taskId))).at(0);
    if (!bot || bot.paused) return null;
    const consumed = await tx.update(schedules)
      .set({ lastRunAt: at.toISOString(), ...(row.kind === "once" ? { enabled: false } : {}) })
      .where(and(
        eq(schedules.id, row.id), eq(schedules.enabled, true), eq(schedules.revision, row.revision),
        row.lastRunAt ? eq(schedules.lastRunAt, row.lastRunAt) : isNull(schedules.lastRunAt),
      ))
      .returning({ id: schedules.id });
    if (!consumed.length) return null;
    await tx.insert(scheduledMessages).values(pendingMessageRow({
      taskId: bot.taskId, text: scheduledTurnText(row, plannedAt), origin: botScheduleOrigin(row.id, row.revision),
      mode: "timed", sendAt: new Date(plannedAt), ownerUserId: row.ownerUserId ?? bot.ownerUserId,
    }));
    return { id: bot.id, taskId: bot.taskId };
  });
  if (!conversation) return;
  // 跑掉一班：上次 / 下次、一次性的「已跑过」都变了。
  publishSchedules(conversation);
  publishPendingMessages(conversation.taskId);
  flushPendingWhenTurnIdle(conversation.taskId);
}

const pad = (value: number) => String(value).padStart(2, "0");
const localMinute = (iso: string) => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/**
 * 送进对话的那段话：开头写明是定时送来的、哪一条、原定什么时候，**指令原文放在最后**（账本从这一条正文里取标签之后
 * 那一段当摘要，db/schema-bots.ts）。
 */
export function scheduledTurnText(row: Pick<Row, "id" | "kind" | "cron" | "message">, plannedAt: string): string {
  const which = row.kind === "once" ? "一次性定时" : `周期定时（cron ${row.cron}）`;
  return [
    "【定时】这条是 Navi 按你建的定时送来的，不是用户刚说的话。",
    `${which}，id ${row.id}，原定 ${localMinute(plannedAt)}（本机时间）。照下面的指令去做，做完把结果直接告诉用户；没有值得说的就不发言。`,
    `${BOT_SCHEDULE_TASK_LABEL}${row.message}`,
  ].join("\n");
}
