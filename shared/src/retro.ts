// 「工作回顾」的数据形状：把一个项目里做过的活按**事**（不是按任务）整理出来。
//
// 一件事可以跨好几天、跨好几条任务和会话；归属单位是项目。整理是服务端在后台跑的
// （server/src/retro/），这里只放接口两头都要认的形状和几个纯函数。
//
// 形状照着已经和用户确认过的样机（daily-recap v3 的 data.js / decisions.js）定：
// 一件事 = 标题 + 来龙去脉 + 状态 + 挂着的任务 + 按天的经过；一条决策单列。

/** 这件事现在的状态：落地了 / 还在推进 / 卡住了 / 放下了。 */
export const RETRO_STATES = ["landed", "moving", "stuck", "dropped"] as const;
export type RetroState = (typeof RETRO_STATES)[number];

/**
 * 后台整理开到哪一档（设置项 retroMode，回顾页和设置页是同一份）：
 *  · all    整理新的并补历史（出厂默认）；
 *  · live   只整理新的：新回合、每日收口照做，补历史停下；
 *  · paused 暂停：什么都不自动跑。用户自己点的「重新整理这一天」照做。
 * 停下不丢活：没整理的回合是从库里算出来的（回合减去记账表），切回来照常补上。
 */
export const RETRO_MODES = ["all", "live", "paused"] as const;
export type RetroMode = (typeof RETRO_MODES)[number];

/** 后台整理正在做哪种活：重整某天 / 现在的回合 / 每日收口 / 补历史。 */
export type RetroActivity = "redo" | "live" | "daily" | "backfill";

/** 一步是谁走的：你（用户）/ 智能体 / 审查。 */
export const RETRO_WHO = ["you", "agent", "review"] as const;
export type RetroWho = (typeof RETRO_WHO)[number];

export interface RetroStep {
  /** 服务端本地时间 HH:MM。 */
  time: string;
  who: RetroWho;
  text: string;
  /** 出自哪条任务；null = 说不清（老数据）。 */
  task: string | null;
}

export interface RetroDay {
  /** 这一天这件事走到了哪，一句话。 */
  gist: string;
  steps: RetroStep[];
  /** 这天收尾时还悬着的；null = 没有。 */
  open: string | null;
}

export interface RetroEvent {
  key: string;
  project: string;
  title: string;
  /** 整件事从头到尾，2–4 句。 */
  summary: string;
  state: RetroState;
  tasks: string[];
  /** 键是服务端本地日期 YYYY-MM-DD。 */
  days: Record<string, RetroDay>;
  updatedAt: string;
}

export interface RetroDecision {
  id: string;
  project: string;
  event: string;
  task: string | null;
  day: string;
  time: string;
  who: "you" | "agent";
  /** 定了什么，不超过 40 字。 */
  decision: string;
  why: string;
  /** 没选的那条路；null = 没有明确的另一条。 */
  instead: string | null;
  /**
   * 出自的那件事的标题，跟着决策一起给：事的列表可能截断、可能被搜索词筛过，拿列表去查「出自哪件事」
   * 会把「列表里没有」当成「没有出处」。null = 那件事已经不在了。
   */
  eventTitle: string | null;
}

export interface RetroTaskRef {
  title: string;
  status: string;
  projectId: string;
}

export interface RetroProjectRef {
  id: string;
  name: string;
}

/**
 * GET /retro/events 的回执。带 `keys=a,b` 时只取这几件（不截断、不按搜索词筛）：决策「出自」的那件
 * 可能早到被截在前 2000 件之外，页面按 key 把它取回来再跳过去。
 */
export interface RetroEventsResult {
  projects: RetroProjectRef[];
  /** 最近的在前；太多时只给前 2000 件，`truncated` = 后面还有（收窄日子范围或加搜索词再看）。 */
  events: RetroEvent[];
  truncated: boolean;
  tasks: Record<string, RetroTaskRef>;
}

/** GET /retro/decisions 的回执。 */
export interface RetroDecisionsResult {
  projects: RetroProjectRef[];
  decisions: RetroDecision[];
  tasks: Record<string, RetroTaskRef>;
}

/** GET /retro/status：后台整理做到哪了。 */
export interface RetroStatus {
  /** 已经收尾、还没整理的回合（含正在等任务空闲的）；不含补历史那一批。 */
  pending: number;
  /** 正在整理的那一批有几个回合。收口时是 0（收的是一天，不是回合），在不在跑看 activity。 */
  working: number;
  /** 正在跑哪种活；null = 空闲。 */
  activity: RetroActivity | null;
  /** 还没补完的历史回合。 */
  backlog: number;
  /** 上一次每日收口跑完的时刻（ISO）；null = 从没跑过。 */
  dailyRanAt: string | null;
  /** 排着的「重新整理某一天」。 */
  redo: { projectId: string; day: string }[];
  /** 最近一次整理失败的原因（模型输出不合格、执行器起不来…）；null = 最近没失败，或失败的不是你看得见的项目。 */
  lastError: string | null;
  /** 眼下开在哪一档。 */
  mode: RetroMode;
  /**
   * 档位的修订号：每改一次档加一，跟 mode 在同一个事务里读出来。前端拿它判哪份更新，不看请求的先后 ——
   * 请求发出的先后不等于服务端处理的先后，晚到的旧读不许把刚切的档盖回去。
   */
  modeRevision: number;
  /** 正在跑的那一批是这一档不再做的活（刚切了档）：不强停，做完这一批就停。 */
  stopping: boolean;
}

/** 服务端本地日期 YYYY-MM-DD（不走 UTC：日子按这台机器的时区切）。 */
export function localDay(at: string | number | Date): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 服务端本地时刻 HH:MM。 */
export function localTime(at: string | number | Date): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 是不是一个真实存在的日子（2026-02-30 这种会被 Date 顺延到三月，按原样回读一遍才认）。 */
export const isRetroDay = (value: unknown): value is string =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && localDay(`${value}T00:00:00`) === value;

// —— 时间线的先后：服务端截断前 2000 件（server/src/retro/read.ts）和页面上排时间线都用这一份 ——
// 截断选哪 2000 件和页面怎么排必须是同一个先后，不然服务端留下的「最近」和页面眼里的「最近」不是
// 同一批（比如按整理时间截，补历史时整理得晚的凌晨那件就会把当天深夜才动过的那件挤出去）。

/** 一件事最后一次动静：经过里最后一天 + 那天最后一步的时刻（步骤按时间排好；没有步骤按 00:00）。 */
export function retroLastActivity(event: RetroEvent): string {
  const last = Object.keys(event.days).sort().at(-1) ?? "";
  return `${last} ${event.days[last]?.steps.at(-1)?.time ?? "00:00"}`;
}

/** 最后一次动静晚的在前；一样晚的，整理得晚的在前，再一样按 key，保证是全序。 */
export function compareRetroEvents(a: RetroEvent, b: RetroEvent): number {
  return retroLastActivity(b).localeCompare(retroLastActivity(a))
    || b.updatedAt.localeCompare(a.updatedAt)
    || a.key.localeCompare(b.key);
}

// —— 搜索口径：服务端（server/src/retro/read.ts）筛、页面上筛和高亮都用这一份 ——
//
// 列表截断时页面拿服务端筛过的那份当结果、再在页面上筛一遍和高亮。两边口径一有出入，就会出现
// 服务端按某段字留下、页面上又筛掉（或者反过来，服务端先截掉了页面上本该命中的那件），所以搜什么、
// 词怎么切、搜索词最长多长都只在这里写一次。

/** 搜索词最长几个字：再长的部分两边都不看（输入框也限在这么长）。 */
export const RETRO_QUERY_MAX = 200;

/** 按空白切开、不分大小写；每个词都要命中。 */
export function retroTerms(q: string | null | undefined): string[] {
  return (q ?? "").slice(0, RETRO_QUERY_MAX).trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/** 没有词时不算命中（筛不筛由调用方先看词有没有）。 */
export function retroHits(text: string, terms: string[]): boolean {
  if (!terms.length) return false;
  const lower = text.toLowerCase();
  return terms.every((term) => lower.includes(term));
}

/**
 * 一件事能被搜到的字，分两截：`surface` 折着也看得见（标题、来龙去脉），`inside` 展开才有（每天那一句、
 * 每一步、最后一天还悬着的、挂着的任务标题）。页面上每一样都摆在卡片上、命中会高亮；早几天收尾时
 * 悬着的那句卡片上不摆（多半后来解决了），所以也不算。`taskTitle` 给 "" = 那条任务已经不在了。
 */
export function retroEventText(event: RetroEvent, taskTitle: (taskId: string) => string): { surface: string; inside: string } {
  const days = Object.keys(event.days).sort();
  const last = days.at(-1);
  return {
    surface: [event.title, event.summary].join("\n"),
    inside: [
      ...days.flatMap((day) => {
        const seg = event.days[day];
        return seg ? [seg.gist, ...seg.steps.map((step) => step.text)] : [];
      }),
      (last && event.days[last]?.open) ?? "",
      ...event.tasks.map(taskTitle),
    ].join("\n"),
  };
}

/** 一条决策能被搜到的字：定了什么、为什么、没选什么、出自的那件事。 */
export const retroDecisionText = (decision: RetroDecision) =>
  [decision.decision, decision.why, decision.instead ?? "", decision.eventTitle ?? ""].join("\n");
