// 工作回顾的读端：按项目集合 + 日子范围 + 搜索词取事和关键决策，带上挂着的任务（标题、状态、项目）。
//
// 日子范围对事的意思是「这段时间里有经过的事」，返回的经过也只留范围里的那几天 —— 页面按天排，
// 范围外那几天不该冒出来。搜索词按空白切开、每个词都要命中（不分大小写），命中范围是一件事的
// 标题、来龙去脉、各天那句、步骤、悬着的、挂着的任务标题；决策是定了什么、为什么、没选的、所属事的标题。
import { and, eq, inArray, isNull } from "drizzle-orm";
import type {
  RetroDay, RetroDecision, RetroDecisionsResult, RetroEvent, RetroEventsResult, RetroProjectRef, RetroState, RetroTaskRef,
} from "@navi/shared/retro";
import { db } from "../db/index.js";
import { projects, retroDecisions, retroEventDays, retroEventTasks, retroEvents, tasks } from "../db/schema.js";
import { parseSteps } from "./apply.js";

export type RetroQuery = {
  /** 已经按可见性裁过的项目 id。 */
  projectIds: string[];
  from?: string;
  to?: string;
  q?: string;
};

const MAX_EVENTS = 2000;

const termsOf = (q: string | undefined) => (q ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
const hits = (haystack: string, terms: string[]) => {
  const text = haystack.toLowerCase();
  return terms.every((term) => text.includes(term));
};
const inRange = (day: string, query: RetroQuery) => (!query.from || day >= query.from) && (!query.to || day <= query.to);

async function projectRefs(ids: string[]): Promise<RetroProjectRef[]> {
  if (!ids.length) return [];
  return db.select({ id: projects.id, name: projects.name }).from(projects).where(inArray(projects.id, ids));
}

async function taskRefs(ids: Iterable<string>): Promise<Record<string, RetroTaskRef>> {
  const list = [...new Set(ids)];
  if (!list.length) return {};
  const rows = await db.select({ id: tasks.id, title: tasks.title, status: tasks.status, projectId: tasks.projectId })
    .from(tasks).where(inArray(tasks.id, list));
  return Object.fromEntries(rows.map((row) => [row.id, { title: row.title, status: row.status, projectId: row.projectId }]));
}

export async function readRetroEvents(query: RetroQuery): Promise<RetroEventsResult> {
  if (!query.projectIds.length) return { projects: [], events: [], tasks: {}, truncated: false };
  const rows = await db.select().from(retroEvents)
    .where(and(inArray(retroEvents.projectId, query.projectIds), isNull(retroEvents.mergedInto)));
  const candidates = rows.filter((row) => (!query.to || row.firstDay <= query.to) && (!query.from || row.lastDay >= query.from));
  const keys = candidates.map((row) => row.key);
  const [days, links] = keys.length
    ? await Promise.all([
        db.select().from(retroEventDays).where(inArray(retroEventDays.eventKey, keys)),
        db.select().from(retroEventTasks).where(inArray(retroEventTasks.eventKey, keys)),
      ])
    : [[], []];
  const events: RetroEvent[] = [];
  for (const row of candidates) {
    const mine = days.filter((d) => d.eventKey === row.key && inRange(d.day, query)).sort((a, b) => a.day.localeCompare(b.day));
    if (!mine.length) continue;
    const dayMap: Record<string, RetroDay> = Object.fromEntries(mine.map((d) => [d.day, { gist: d.gist, open: d.open, steps: parseSteps(d.steps) }]));
    const linked = links.filter((l) => l.eventKey === row.key).map((l) => l.taskId);
    const stepTasks = Object.values(dayMap).flatMap((d) => d.steps.map((s) => s.task)).filter((t): t is string => !!t);
    events.push({
      key: row.key, project: row.projectId, title: row.title, summary: row.summary, state: row.state as RetroState,
      tasks: [...new Set([...linked, ...stepTasks])], days: dayMap, updatedAt: row.updatedAt,
    });
  }
  const refs = await taskRefs(events.flatMap((e) => e.tasks));
  const terms = termsOf(query.q);
  const matched = terms.length
    ? events.filter((e) => hits([
        e.title, e.summary,
        ...Object.values(e.days).flatMap((d) => [d.gist, d.open ?? "", ...d.steps.map((s) => s.text)]),
        ...e.tasks.map((t) => refs[t]?.title ?? ""),
      ].join("\n"), terms))
    : events;
  const lastDay = (e: RetroEvent) => Object.keys(e.days).at(-1) ?? "";
  matched.sort((a, b) => lastDay(b).localeCompare(lastDay(a)) || b.updatedAt.localeCompare(a.updatedAt));
  const shown = matched.slice(0, MAX_EVENTS);
  const used = new Set(shown.flatMap((e) => e.tasks));
  return {
    projects: await projectRefs(query.projectIds),
    events: shown,
    truncated: matched.length > shown.length,
    tasks: Object.fromEntries(Object.entries(refs).filter(([taskId]) => used.has(taskId))),
  };
}

export async function readRetroDecisions(query: RetroQuery): Promise<RetroDecisionsResult> {
  if (!query.projectIds.length) return { projects: [], decisions: [], tasks: {} };
  const rows = (await db.select().from(retroDecisions)
    .where(and(inArray(retroDecisions.projectId, query.projectIds), eq(retroDecisions.status, "kept"))))
    .filter((row) => inRange(row.day, query));
  const eventKeys = [...new Set(rows.map((row) => row.eventKey))];
  const titles = new Map(eventKeys.length
    ? (await db.select({ key: retroEvents.key, title: retroEvents.title }).from(retroEvents).where(inArray(retroEvents.key, eventKeys)))
      .map((row) => [row.key, row.title])
    : []);
  const terms = termsOf(query.q);
  const decisions: RetroDecision[] = rows
    .filter((row) => !terms.length || hits([row.decision, row.why, row.instead ?? "", titles.get(row.eventKey) ?? ""].join("\n"), terms))
    .map((row): RetroDecision => ({
      id: row.id, project: row.projectId, event: row.eventKey, task: row.taskId, day: row.day, time: row.time,
      who: row.who === "agent" ? "agent" : "you", decision: row.decision, why: row.why, instead: row.instead,
    }))
    .sort((a, b) => b.day.localeCompare(a.day) || b.time.localeCompare(a.time));
  return {
    projects: await projectRefs(query.projectIds),
    decisions,
    tasks: await taskRefs(decisions.map((d) => d.task).filter((t): t is string => !!t)),
  };
}
