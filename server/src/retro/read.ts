// 工作回顾的读端：按项目集合 + 日子范围 + 搜索词取事和关键决策，带上挂着的任务（标题、状态、项目）。
//
// 日子范围对事的意思是「这段时间里有经过的事」，返回的经过也只留范围里的那几天 —— 页面按天排，
// 范围外那几天不该冒出来。搜索词怎么切、搜哪些字跟页面是同一份（shared/retro 的 retroTerms /
// retroEventText / retroDecisionText）：截断时页面拿这里筛过的结果再筛一遍、再高亮，两边口径不同就会漏。
//
// 带 keys 时只取那几件，不截断也不按搜索词筛：决策「出自」的那件事可能在前 2000 件之外，页面按 key 取回。
import { and, eq, inArray, isNull } from "drizzle-orm";
import { retroDecisionText, retroEventText, retroHits, retroTerms } from "@navi/shared/retro";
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
  /** 只取这几件事（不截断、不筛搜索词）。 */
  keys?: string[];
};

const MAX_EVENTS = 2000;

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
  if (query.keys && !query.keys.length) return { projects: await projectRefs(query.projectIds), events: [], tasks: {}, truncated: false };
  const rows = await db.select().from(retroEvents)
    .where(and(
      inArray(retroEvents.projectId, query.projectIds),
      isNull(retroEvents.mergedInto),
      query.keys ? inArray(retroEvents.key, query.keys) : undefined,
    ));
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
  const terms = query.keys ? [] : retroTerms(query.q);
  const matched = terms.length
    ? events.filter((e) => {
        const text = retroEventText(e, (t) => refs[t]?.title ?? "");
        return retroHits(`${text.surface}\n${text.inside}`, terms);
      })
    : events;
  const lastDay = (e: RetroEvent) => Object.keys(e.days).at(-1) ?? "";
  matched.sort((a, b) => lastDay(b).localeCompare(lastDay(a)) || b.updatedAt.localeCompare(a.updatedAt));
  const shown = query.keys ? matched : matched.slice(0, MAX_EVENTS);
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
  const terms = retroTerms(query.q);
  const decisions: RetroDecision[] = rows
    .map((row): RetroDecision => ({
      id: row.id, project: row.projectId, event: row.eventKey, task: row.taskId, day: row.day, time: row.time,
      who: row.who === "agent" ? "agent" : "you", decision: row.decision, why: row.why, instead: row.instead,
      eventTitle: titles.get(row.eventKey) ?? null,
    }))
    .filter((decision) => !terms.length || retroHits(retroDecisionText(decision), terms))
    .sort((a, b) => b.day.localeCompare(a.day) || b.time.localeCompare(a.time));
  return {
    projects: await projectRefs(query.projectIds),
    decisions,
    tasks: await taskRefs(decisions.map((d) => d.task).filter((t): t is string => !!t)),
  };
}
