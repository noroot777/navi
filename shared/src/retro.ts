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

/** GET /retro/events 的回执。 */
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
  /** 正在整理的那一批有几个回合；0 = 空闲。 */
  working: number;
  /** 还没补完的历史回合。 */
  backlog: number;
  /** 上一次每日收口跑完的时刻（ISO）；null = 从没跑过。 */
  dailyRanAt: string | null;
  /** 排着的「重新整理某一天」。 */
  redo: { projectId: string; day: string }[];
  /** 最近一次整理失败的原因（模型输出不合格、执行器起不来…）；null = 最近没失败，或失败的不是你看得见的项目。 */
  lastError: string | null;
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
