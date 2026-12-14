// Bot 的定时（docs/bots.md §5）。服务端实现在 server/src/bot/schedules.ts。
//
// 一条定时 = 到点把一句指令作为一条消息送进 Bot 的对话。存在 `schedules` 表里（跟任务的「到点重跑」同一张表、
// 同一个 30 秒 tick），`message` 非空的那几行就是这种；送进对话走待发送消息（origin = `bot-schedule:<定时 id>:<配置代次>`），
// 所以忙时排队、Bot 暂停时等着、用户的话排在前面，都是现成的那一套。
import { cronError, cronMinGapMinutes } from "./cron.ts";

/** 一个 Bot 最多几条定时。 */
export const BOT_SCHEDULE_MAX = 20;
/** 指令最长几个字。 */
export const BOT_SCHEDULE_MESSAGE_MAX = 500;
/** 周期定时相邻两次最短隔几分钟：每一次都是 Bot 的一整个回合。 */
export const BOT_SCHEDULE_MIN_GAP_MINUTES = 15;

/**
 * 到点落下的那条消息的来源：`bot-schedule:<定时 id>:<配置代次>`。代次是那条定时的配置版本（改时间、改指令、暂停 / 恢复
 * 都会加一），送进对话之前按它核：配置已经变了的那一次不送（server/src/bot/schedules.ts `botScheduleStale`）。
 */
export const botScheduleOrigin = (scheduleId: string, revision: number) => `bot-schedule:${scheduleId}:${revision}`;

const ORIGIN = /^bot-schedule:([^:]+):(\d+)$/;

/** 待发送消息的来源是某条 Bot 定时就给它的 id 和落下时的配置代次，不是给 null。 */
export function botScheduleOriginOf(origin: string | null | undefined): { scheduleId: string; revision: number } | null {
  const match = origin ? ORIGIN.exec(origin) : null;
  return match ? { scheduleId: match[1]!, revision: Number(match[2]) } : null;
}

/**
 * 送进对话的正文里，指令原文前面的那个标签。指令放在正文最后，账本（server/src/db/schema-bots.ts 的触发器）从这一次消息
 * 自己的正文里取标签之后那一段当摘要 —— 送的是哪句就记哪句，不回头读之后可能改过的定时。
 */
export const BOT_SCHEDULE_TASK_LABEL = "要做的事：";

export interface BotSchedule {
  id: string;
  botId: string;
  /** once = 到 `at` 那一刻跑一次；cron = 按 `cron`（本机时区五段式）周期跑。 */
  kind: "once" | "cron";
  at: string | null;
  cron: string | null;
  /** 到点送进对话的那句指令。 */
  message: string;
  /** false = 暂停了（一次性的跑过之后也是 false，`lastRunAt` 非空）。 */
  enabled: boolean;
  lastRunAt: string | null;
  /** 下一次什么时候跑；暂停了、一次性已经跑过、周期一年内都不中的是 null。Bot 整个暂停时照算，界面另看 Bot 的暂停。 */
  nextRunAt: string | null;
  createdAt: string;
}

export interface BotScheduleInput {
  kind: "once" | "cron";
  at?: string | null;
  cron?: string | null;
  message: string;
}

/** 改一条：给了 kind / at / cron 就是改时间（跑过的一次性也就重新排上）；enabled 是暂停 / 恢复。 */
export type BotSchedulePatch = Partial<BotScheduleInput> & { enabled?: boolean };

/** ISO 时刻末尾写明了时区（Z 或 ±hh:mm）。 */
const ZONED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;

/** 时间这一半的校验（kind + at / cron），对了给 null。一次性的时间要在将来（`now` 由调用方给，测试可以钉死）。 */
export function botScheduleTimingError(input: { kind?: unknown; at?: unknown; cron?: unknown }, now: number): string | null {
  if (input.kind === "once") {
    // 时区必须写明：不写的话按服务器所在时区解释，跟用户说的「九点」可能差好几个钟头。
    if (typeof input.at !== "string" || Number.isNaN(Date.parse(input.at)) || !ZONED.test(input.at.trim())) {
      return "一次性定时要给 at：带时区的 ISO 时刻（例如 2026-12-15T09:00:00+08:00 或 2026-12-15T01:00:00Z）";
    }
    if (Date.parse(input.at) <= now) return "一次性定时的时间已经过了，换一个将来的时刻";
    return null;
  }
  if (input.kind === "cron") {
    if (typeof input.cron !== "string" || !input.cron.trim()) return "周期定时要给 cron：五段式 分 时 日 月 周（本机时区）";
    const wrong = cronError(input.cron);
    if (wrong) return wrong;
    if (cronMinGapMinutes(input.cron) < BOT_SCHEDULE_MIN_GAP_MINUTES) return `太密了：周期定时相邻两次至少隔 ${BOT_SCHEDULE_MIN_GAP_MINUTES} 分钟`;
    return null;
  }
  return "kind 要是 once（一次性）或 cron（周期）";
}

export function botScheduleMessageError(message: unknown): string | null {
  if (typeof message !== "string" || !message.trim()) return "要给到点送进对话的那句指令（message）";
  if (message.trim().length > BOT_SCHEDULE_MESSAGE_MAX) return `指令最长 ${BOT_SCHEDULE_MESSAGE_MAX} 字`;
  return null;
}

/** 会话里那一回合是哪条定时送来的（前端据此画时钟标记）。`at` = 原定那一刻（Bot 暂停、对话在忙时会晚送）。 */
export interface BotScheduleTrigger {
  scheduleId: string;
  at: string;
}
