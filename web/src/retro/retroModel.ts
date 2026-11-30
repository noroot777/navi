// 工作回顾页的纯逻辑：日子怎么写、一件事怎么排、搜索怎么命中、速览怎么分组。不碰 React，
// 页面上的几块组件都从这里取同一份判据（折没折、命中没命中），免得各算各的对不上。
import type { RetroDecision, RetroEvent, RetroState, RetroWho } from "@navi/shared/retro";
import { localDay } from "@navi/shared/retro";

export const STATE_WORD: Record<RetroState, string> = { landed: "落地了", moving: "还在推进", stuck: "卡住了", dropped: "放下了" };
export const WHO_WORD: Record<RetroWho, string> = { you: "你", agent: "智能体", review: "审查" };
const WEEK = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

/** 一件事加上排版要用的几样：经过的天（从早到晚）、头尾两天、最后一次动静、一共几步。 */
export type RetroItem = RetroEvent & {
  dayList: string[];
  first: string;
  last: string;
  lastAt: string;
  stepCount: number;
};

export function toItems(events: RetroEvent[]): RetroItem[] {
  const items = events.flatMap((event): RetroItem[] => {
    const dayList = Object.keys(event.days).sort();
    const first = dayList[0];
    const last = dayList.at(-1);
    if (!first || !last) return [];
    const steps = event.days[last]?.steps ?? [];
    return [{
      ...event,
      dayList,
      first,
      last,
      lastAt: `${last} ${steps.at(-1)?.time ?? "00:00"}`,
      stepCount: dayList.reduce((n, day) => n + (event.days[day]?.steps.length ?? 0), 0),
    }];
  });
  return items.sort((a, b) => b.lastAt.localeCompare(a.lastAt) || b.updatedAt.localeCompare(a.updatedAt));
}

export function sortDecisions(decisions: RetroDecision[]): RetroDecision[] {
  return [...decisions].sort((a, b) => `${b.day} ${b.time}`.localeCompare(`${a.day} ${a.time}`));
}

// —— 日子：键是服务端本地日期 YYYY-MM-DD，按 UTC 零点解析只为取月、日、星期，不涉及时区换算 ——
const dateOf = (day: string) => new Date(`${day}T00:00:00Z`);
export const monthDay = (day: string) => { const d = dateOf(day); return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日`; };
export const weekday = (day: string) => WEEK[dateOf(day).getUTCDay()] ?? "";
export function relativeDay(day: string, today = localDay(Date.now())): string {
  const diff = Math.round((dateOf(today).getTime() - dateOf(day).getTime()) / 864e5);
  return diff === 0 ? "今天" : diff === 1 ? "昨天" : weekday(day);
}
export function daySpan(item: RetroItem): string {
  if (item.first === item.last) return monthDay(item.first);
  const a = dateOf(item.first);
  const b = dateOf(item.last);
  return a.getUTCMonth() === b.getUTCMonth() && a.getUTCFullYear() === b.getUTCFullYear()
    ? `${monthDay(item.first)} – ${b.getUTCDate()}日`
    : `${monthDay(item.first)} – ${monthDay(item.last)}`;
}

// —— 搜索：按空白切开、每个词都要命中、不分大小写（跟服务端 read.ts 同一个口径） ——
export const searchTerms = (q: string) => q.trim().toLowerCase().split(/\s+/).filter(Boolean);
export function hitsAll(text: string, terms: string[]): boolean {
  if (!terms.length) return false;
  const lower = text.toLowerCase();
  return terms.every((term) => lower.includes(term));
}

export type TitleOf = (taskId: string) => string;

/** 不展开也看得见的那几样：标题、来龙去脉、项目名。 */
export const surfaceText = (item: RetroItem, projectName: string) => [item.title, item.summary, projectName].join("\n");
/** 折起来才藏着的：每天那一句、每一步、还悬着的、挂着的任务名。 */
export function insideText(item: RetroItem, titleOf: TitleOf): string {
  return [
    ...item.dayList.flatMap((day) => {
      const seg = item.days[day];
      return seg ? [seg.gist, seg.open ?? "", ...seg.steps.map((step) => step.text)] : [];
    }),
    ...item.tasks.map(titleOf),
  ].join("\n");
}
export const decisionText = (decision: RetroDecision, eventTitle: string, projectName: string) =>
  [decision.decision, decision.why, decision.instead ?? "", eventTitle, projectName].join("\n");

/**
 * 搜到的字藏在折起来的经过里时，那件事自动打开，不然看不见命中在哪。外面已经全中了就不必开 ——
 * 命中就在眼前。
 */
export function opensForSearch(surface: string, inside: string, terms: string[]): boolean {
  if (!terms.length || hitsAll(surface, terms)) return false;
  const lower = inside.toLowerCase();
  return terms.some((term) => lower.includes(term));
}

/** 把一段字按命中词切开，奇数段是命中。 */
export function splitHits(text: string, terms: string[]): string[] {
  if (!terms.length || !text) return [text];
  const pattern = new RegExp(`(${terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi");
  return text.split(pattern);
}

// —— 锚点：时间线上每一块、跨天的事每天那一行，速览和「出自哪件事」都按它跳 ——
export const eventAnchor = (key: string) => `ev:${key}`;
export const dayAnchor = (key: string, day: string) => `dl:${key}:${day}`;
export const decisionAnchor = (id: string) => `dc:${id}`;
/** 一件事在速览里那一天该跳到哪：跨天的跳到那天那一行，只有一天的跳到这件事本身。 */
export const glanceAnchor = (item: RetroItem, day: string) => (item.dayList.length > 1 ? dayAnchor(item.key, day) : eventAnchor(item.key));

/** 时间线左边那条细轴：和上一条同一天就不写。 */
export function axisDays<T>(rows: T[], dayOf: (row: T) => string): (string | null)[] {
  let previous: string | null = null;
  return rows.map((row) => {
    const day = dayOf(row);
    const shown = day !== previous ? day : null;
    previous = day;
    return shown;
  });
}

/** 按天分组，新的一天在前；组里保持传进来的先后。 */
export function groupByDay<T>(entries: { day: string; value: T }[]): { day: string; values: T[] }[] {
  const byDay = new Map<string, T[]>();
  for (const entry of entries) {
    const list = byDay.get(entry.day) ?? [];
    list.push(entry.value);
    byDay.set(entry.day, list);
  }
  return [...byDay.entries()].sort((a, b) => b[0].localeCompare(a[0])).map(([day, values]) => ({ day, values }));
}
