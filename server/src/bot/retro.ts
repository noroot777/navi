// Bot 查用户的工作回顾（docs/bots.md §6「用户的工作回顾」）：跟 /retro/events、/retro/decisions 读同一份数据
// （retro/read.ts），范围是 Bot 这一轮看得见的项目（跨项目），按日子范围、项目、关键词筛。
//
// **没整理完的日子不给半截的回顾**，退回那天的任务列表并说明。哪天算「没整理完」（看的都是这几个项目）：
//   · 那天收尾的回合 / 审查结论还有没整理的（retro/units.ts 的差集，正文暂时读不到的也算）；
//   · 那天有新东西还没收口（retro_days.dirty）—— 当天的每日收口要过了零点才跑，所以「今天」只要有动静就算没整理完；
//   · 那天正在重新整理（retro_redo）。
// 整理暂停着就一直算没整理完，照样退回任务列表 —— 说的是实情。
import type { BotRetroFallbackTask, BotRetroResult } from "@navi/shared/bot";
import { localDay, retroHits, retroTerms, type RetroTaskRef } from "@navi/shared/retro";
import { and, eq, gte, inArray, lte } from "drizzle-orm";
import { db, dbClient } from "../db/index.js";
import { retroDays } from "../db/schema.js";
import type { InValue } from "../db/node-sqlite-client.js";
import { readRetroDecisions, readRetroEvents } from "../retro/read.js";
import { redoJobs } from "../retro/redo.js";
import { dayRange, pendingUnits } from "../retro/units.js";

/** 一次最多查几天：再长回顾就太大了，让 Bot 分段查。 */
export const BOT_RETRO_MAX_DAYS = 31;
/** 退回任务列表时每天最多列几条。 */
const FALLBACK_MAX = 100;

export type BotRetroQuery = { since: string; until: string; q?: string; projectIds: string[] };

/** since..until 逐日（含两端）；倒着给或超过上限给错误句。 */
export function retroDaysBetween(since: string, until: string): string[] | { error: string } {
  if (since > until) return { error: "since 不能晚于 until" };
  const days: string[] = [];
  for (const d = new Date(`${since}T12:00:00`); localDay(d) <= until; d.setDate(d.getDate() + 1)) {
    days.push(localDay(d));
    if (days.length > BOT_RETRO_MAX_DAYS) return { error: `一次最多查 ${BOT_RETRO_MAX_DAYS} 天，分段查` };
  }
  return days;
}

/** 这几个项目里，这段日子中哪几天回顾还没整理完。 */
async function pendingDaysOf(projectIds: string[], days: string[]): Promise<Set<string>> {
  const pending = new Set<string>();
  if (!projectIds.length || !days.length) return pending;
  const from = dayRange(days[0]!).from;
  const to = dayRange(days.at(-1)!).to;
  for (const unit of await pendingUnits({ projectIds, from, to, limit: 5000 })) pending.add(localDay(unit.at));
  const dirty = await db.select({ day: retroDays.day }).from(retroDays).where(and(
    inArray(retroDays.projectId, projectIds), eq(retroDays.dirty, true), gte(retroDays.day, days[0]!), lte(retroDays.day, days.at(-1)!),
  ));
  for (const row of dirty) pending.add(row.day);
  const wanted = new Set(projectIds);
  for (const job of await redoJobs()) if (wanted.has(job.projectId)) pending.add(job.day);
  return new Set(days.filter((day) => pending.has(day)));
}

/** 那天在这几个项目里有动静的任务（回合开始或收尾、或那天建的），最近有动静的在前。 */
async function tasksActiveOn(projectIds: string[], day: string, terms: string[]): Promise<{ tasks: BotRetroFallbackTask[]; truncated: boolean }> {
  const { from, to } = dayRange(day);
  const args: Record<string, InValue> = { from, to };
  const names = projectIds.map((projectId, i) => {
    args[`p${i}`] = projectId;
    return `:p${i}`;
  });
  const rows = (await dbClient.execute({
    sql: `SELECT t.id AS id, t.title AS title, t.status AS status, t.project_id AS project, p.name AS projectName, max(x.at) AS last
      FROM (
        SELECT task_id AS task, started_at AS at FROM session_turns WHERE started_at >= :from AND started_at < :to
        UNION ALL SELECT task_id, ended_at FROM session_turns WHERE ended_at >= :from AND ended_at < :to
        UNION ALL SELECT id, created_at FROM tasks WHERE created_at >= :from AND created_at < :to
      ) AS x
      JOIN tasks t ON t.id = x.task
      JOIN projects p ON p.id = t.project_id
      WHERE t.project_id IN (${names.join(", ")})
      GROUP BY t.id ORDER BY last DESC`,
    args,
  })).rows.map((row): BotRetroFallbackTask => ({
    id: String(row.id), title: String(row.title ?? ""), status: String(row.status), projectId: String(row.project),
    projectName: String(row.projectName ?? ""), lastActiveAt: String(row.last),
  }));
  const matched = terms.length ? rows.filter((row) => retroHits(row.title, terms)) : rows;
  return { tasks: matched.slice(0, FALLBACK_MAX), truncated: matched.length > FALLBACK_MAX };
}

export async function readBotRetro(query: BotRetroQuery): Promise<BotRetroResult> {
  const days = retroDaysBetween(query.since, query.until);
  if (!Array.isArray(days)) throw new Error(days.error);
  const pending = await pendingDaysOf(query.projectIds, days);
  const ready = days.filter((day) => !pending.has(day));
  const base = { projectIds: query.projectIds, from: query.since, to: query.until, q: query.q };
  const [events, decisions] = ready.length
    ? await Promise.all([readRetroEvents(base), readRetroDecisions(base)])
    : [null, null];
  // 没整理完的那几天从事的经过里摘掉（那是半截的），摘空了的事不列。
  const readySet = new Set(ready);
  const keptEvents = (events?.events ?? []).flatMap((event) => {
    const kept = Object.entries(event.days).filter(([day]) => readySet.has(day));
    return kept.length ? [{ ...event, days: Object.fromEntries(kept) }] : [];
  });
  const keptDecisions = (decisions?.decisions ?? []).filter((decision) => readySet.has(decision.day));
  const refs: Record<string, RetroTaskRef> = { ...events?.tasks, ...decisions?.tasks };
  const used = new Set([...keptEvents.flatMap((event) => event.tasks), ...keptDecisions.flatMap((decision) => decision.task ? [decision.task] : [])]);
  const terms = retroTerms(query.q);
  const fallback = [];
  for (const day of days.filter((candidate) => pending.has(candidate))) {
    fallback.push({ day, ...(query.projectIds.length ? await tasksActiveOn(query.projectIds, day, terms) : { tasks: [], truncated: false }) });
  }
  return {
    since: query.since, until: query.until, readyDays: ready, pendingDays: [...pending],
    note: pending.size ? `${[...pending].join("、")} 的回顾还没整理完，这几天以下按任务列（fallback），回答时要跟用户说明这一点。` : null,
    events: keptEvents, decisions: keptDecisions,
    tasks: Object.fromEntries(Object.entries(refs).filter(([taskId]) => used.has(taskId))),
    projects: events?.projects ?? decisions?.projects ?? [],
    truncated: events?.truncated ?? false,
    fallback,
  };
}
