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
// 原定时刻）。单条定时停掉或删掉时，它到点落下、还没送进对话的那一条一起撤回。
//
// 一次性的 fire 之后 enabled = false、last_run_at 记下那一刻（跟任务的定时同一个口径），改时间就重新排上。
import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { cronMatches, nextCronRun } from "@navi/shared/cron";
import {
  BOT_SCHEDULE_MAX, botScheduleMessageError, botScheduleOrigin, botScheduleTimingError,
  type BotSchedule, type BotScheduleInput, type BotSchedulePatch,
} from "@navi/shared/bot-schedule";
import { db } from "../db/index.js";
import { scheduledMessages, schedules } from "../db/schema.js";
import { id, now } from "../util.js";
import { botOfTask, type BotRow } from "./registry.js";

type Row = typeof schedules.$inferSelect;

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
    id: id(), taskId: bot.taskId, ...timing, enabled: true, lastRunAt: null,
    // 到点落下的那条消息按主人跑（同 Bot 对话上的别的系统唤醒）；主人被停用时按这一列一并暂停（auth/user-routes.ts）。
    ownerUserId: bot.ownerUserId, message, createdAt: now(),
  };
  // 数和写在同一笔里：一轮里并发建几条也越不过上限。
  await db.transaction(async (tx) => {
    const [{ count }] = await tx.select({ count: sql<number>`count(*)` }).from(schedules).where(ofBot(bot));
    if (Number(count) >= BOT_SCHEDULE_MAX) throw new BotScheduleError(`定时最多 ${BOT_SCHEDULE_MAX} 条，先删掉用不着的`, 409);
    await tx.insert(schedules).values(row);
  });
  return botScheduleView(bot, row);
}

/**
 * 改一条。给了 kind / at / cron = 改时间：照新的重新排上（跑过的一次性也一样），没说 enabled 就当恢复。
 * 只给 enabled = 暂停 / 恢复：跑过的一次性恢复不了（先改时间），时间已经过了的一次性也不行（恢复了会当场送）。
 */
export async function updateBotSchedule(bot: BotRow, scheduleId: string, patch: BotSchedulePatch): Promise<BotSchedule> {
  if (!patch || typeof patch !== "object") throw new BotScheduleError("请求体要是 JSON 对象");
  if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") throw new BotScheduleError("enabled 只能是 true 或 false");
  const row = await rowOf(bot, scheduleId);
  const set: Partial<Row> = {};
  if (patch.message !== undefined) set.message = messageOf(patch.message);
  const retimed = patch.kind !== undefined || patch.at !== undefined || patch.cron !== undefined;
  if (retimed) {
    const kind = patch.kind ?? row.kind;
    Object.assign(set, timingOf({ kind, at: patch.at ?? (kind === row.kind ? row.at : undefined), cron: patch.cron ?? (kind === row.kind ? row.cron : undefined) }));
    set.lastRunAt = null;
    set.enabled = patch.enabled ?? true;
  } else if (patch.enabled !== undefined) {
    if (patch.enabled && !row.enabled && row.kind === "once") {
      if (row.lastRunAt) throw new BotScheduleError("这条一次性定时已经跑过了，要再跑就改一个新时间", 409);
      const wrong = botScheduleTimingError(row, Date.now());
      if (wrong) throw new BotScheduleError(wrong, 409);
    }
    set.enabled = patch.enabled;
  }
  if (!Object.keys(set).length) return botScheduleView(bot, row);
  await db.update(schedules).set(set).where(eq(schedules.id, row.id));
  // 停掉了、或者改了时间（之前那一班作废）：到点落下还没送的那一条撤回。只改指令不撤，送的时候已经是旧指令了也认。
  if (set.enabled === false || retimed) await withdrawFired(bot, row.id, set.enabled === false ? "定时已暂停" : "定时改了时间");
  return botScheduleView(bot, { ...row, ...set });
}

export async function deleteBotSchedule(bot: BotRow, scheduleId: string): Promise<void> {
  const row = await rowOf(bot, scheduleId);
  await db.delete(schedules).where(eq(schedules.id, row.id));
  await withdrawFired(bot, row.id, "定时已删除");
}

/** 这条定时到点落下、还没送进对话（没在送）的那几条，撤回。 */
async function withdrawFired(bot: Pick<BotRow, "taskId">, scheduleId: string, reason: string): Promise<void> {
  const fired = await db.select().from(scheduledMessages).where(and(
    eq(scheduledMessages.taskId, bot.taskId), eq(scheduledMessages.origin, botScheduleOrigin(scheduleId)),
    eq(scheduledMessages.status, "pending"), isNull(scheduledMessages.deliveringSince),
  ));
  if (!fired.length) return;
  const { cancelPendingMessage } = await import("../pending-messages.js");
  for (const message of fired) await cancelPendingMessage(message, reason);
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
 * 进程死在中间，都不会一班落两条或者消费了却没落。Bot 暂停、Bot 不在了不消费，下一个 tick 再看。
 */
export async function fireBotSchedule(row: Row, at: Date): Promise<void> {
  const plannedAt = dueAt(row, at);
  if (!plannedAt || !row.message) return;
  const bot = await botOfTask(row.taskId);
  if (!bot || bot.paused) return;
  const { pendingMessageRow, publishPendingMessages, flushPendingWhenTurnIdle } = await import("../pending-messages.js");
  const fired = await db.transaction(async (tx) => {
    const consumed = await tx.update(schedules)
      .set({ lastRunAt: at.toISOString(), ...(row.kind === "once" ? { enabled: false } : {}) })
      .where(and(
        eq(schedules.id, row.id), eq(schedules.enabled, true),
        row.lastRunAt ? eq(schedules.lastRunAt, row.lastRunAt) : isNull(schedules.lastRunAt),
      ))
      .returning({ id: schedules.id });
    if (!consumed.length) return false;
    await tx.insert(scheduledMessages).values(pendingMessageRow({
      taskId: bot.taskId, text: scheduledTurnText(row, plannedAt), origin: botScheduleOrigin(row.id),
      mode: "timed", sendAt: new Date(plannedAt), ownerUserId: row.ownerUserId ?? bot.ownerUserId,
    }));
    return true;
  });
  if (!fired) return;
  publishPendingMessages(bot.taskId);
  flushPendingWhenTurnIdle(bot.taskId);
}

const pad = (value: number) => String(value).padStart(2, "0");
const localMinute = (iso: string) => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** 送进对话的那段话：开头写明是定时送来的、哪一条、原定什么时候，然后是指令原文。 */
export function scheduledTurnText(row: Pick<Row, "id" | "kind" | "cron" | "message">, plannedAt: string): string {
  const which = row.kind === "once" ? "一次性定时" : `周期定时（cron ${row.cron}）`;
  return [
    "【定时】这条是 Navi 按你建的定时送来的，不是用户刚说的话。",
    `${which}，id ${row.id}，原定 ${localMinute(plannedAt)}（本机时间）。`,
    `要做的事：${row.message}`,
    "做完把结果直接告诉用户；没有值得说的就不发言。",
  ].join("\n");
}
