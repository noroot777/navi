// Bot 查用户的工作回顾（docs/bots.md §6「用户的工作回顾」）：跟 /retro/events、/retro/decisions 读同一份数据
// （retro/read.ts），范围是 Bot 这一轮看得见的项目（跨项目），按日子范围、项目、关键词筛。
//
// **没整理完的日子不给半截的回顾**，退回那天的任务列表并说明。「整理完」要有正面的证据，不拿「没查到待办」当完成：
// 那天在这几个项目里有过动静（`activityOf` 的四种来源），就得同时满足 ——
//   · 每日收口已经跑过那一天（retro_meta.daily_ran_on 晚于它；收口在过了零点之后才跑，所以今天有动静就一定没整理完，
//     刚建的任务、还在跑的回合都算动静）；
//   · 那天收尾的回合 / 审查结论都整理过了（retro/units.ts `pendingUnitDays`，在库里按天聚合，不截断）；
//   · 那天没有新东西等着收口（retro_days.dirty），也不在重新整理（retro_redo）。
// 那天什么动静都没有就算整理完（回顾本来就是空的）。整理暂停着，有动静的日子就一直算没整理完 —— 说的是实情。
//
// 退回的任务列表跟「有动静」是同一份来源：回合开始 / 收尾、任务建出来、审查结论收尾。
//
// 事和决策按**整理完的那几段连续日子**分段去读（retro/read.ts 本身就只留范围里那几天的经过）：关键词只在这几天的经过
// 里找、截断也只截这几天的，不会因为没整理完那天的经过命中了关键词、或者占满了条数，把整理完的那几天带偏。
import type { BotRetroFallbackTask, BotRetroResult } from "@navi/shared/bot";
import { compareRetroEvents, localDay, retroHits, retroTerms, type RetroDecision, type RetroEvent, type RetroProjectRef, type RetroTaskRef } from "@navi/shared/retro";
import { and, eq, gte, inArray, lte } from "drizzle-orm";
import { db, dbClient } from "../db/index.js";
import { retroDays, retroMeta } from "../db/schema.js";
import type { InValue } from "../db/node-sqlite-client.js";
import { readRetroDecisions, readRetroEvents } from "../retro/read.js";
import { redoJobs } from "../retro/redo.js";
import { dayRange, pendingUnitDays } from "../retro/units.js";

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

type Activity = Map<string, BotRetroFallbackTask[]>;

/** 这段日子里每天在这几个项目里有动静的任务（最近有动静的在前）。来源见文件头。 */
async function activityOf(projectIds: string[], days: string[]): Promise<Activity> {
  const out: Activity = new Map();
  if (!projectIds.length || !days.length) return out;
  const args: Record<string, InValue> = { from: dayRange(days[0]!).from, to: dayRange(days.at(-1)!).to };
  const names = projectIds.map((projectId, i) => {
    args[`p${i}`] = projectId;
    return `:p${i}`;
  });
  const rows = (await dbClient.execute({
    sql: `SELECT t.id AS id, t.title AS title, t.status AS status, t.project_id AS project, p.name AS projectName,
        date(x.at, 'localtime') AS day, max(x.at) AS last
      FROM (
        SELECT task_id AS task, started_at AS at FROM session_turns WHERE started_at >= :from AND started_at < :to
        UNION ALL SELECT task_id, ended_at FROM session_turns WHERE ended_at >= :from AND ended_at < :to
        UNION ALL SELECT id, created_at FROM tasks WHERE created_at >= :from AND created_at < :to
        UNION ALL SELECT run.task_id, r.ended_at FROM free_review_rounds r JOIN free_review_runs run ON run.id = r.run_id
          WHERE r.ended_at >= :from AND r.ended_at < :to
      ) AS x
      JOIN tasks t ON t.id = x.task
      JOIN projects p ON p.id = t.project_id
      WHERE t.project_id IN (${names.join(", ")})
      GROUP BY t.id, day ORDER BY last DESC`,
    args,
  })).rows;
  for (const row of rows) {
    const day = String(row.day);
    if (!out.has(day)) out.set(day, []);
    out.get(day)!.push({
      id: String(row.id), title: String(row.title ?? ""), status: String(row.status), projectId: String(row.project),
      projectName: String(row.projectName ?? ""), lastActiveAt: String(row.last),
    });
  }
  return out;
}

/** 这几个项目里，这段日子中哪几天回顾还没整理完（判据见文件头）。 */
async function pendingDaysOf(projectIds: string[], days: string[], activity: Activity): Promise<Set<string>> {
  if (!projectIds.length || !days.length) return new Set();
  const [units, dirty, jobs, ranOn] = await Promise.all([
    pendingUnitDays({ projectIds, from: dayRange(days[0]!).from, to: dayRange(days.at(-1)!).to }),
    db.select({ day: retroDays.day }).from(retroDays).where(and(
      inArray(retroDays.projectId, projectIds), eq(retroDays.dirty, true), gte(retroDays.day, days[0]!), lte(retroDays.day, days.at(-1)!),
    )),
    redoJobs(),
    db.select({ value: retroMeta.value }).from(retroMeta).where(eq(retroMeta.key, "daily_ran_on")).then((rows) => rows.at(0)?.value ?? null),
  ]);
  const wanted = new Set(projectIds);
  const open = new Set([...units, ...dirty.map((row) => row.day), ...jobs.filter((job) => wanted.has(job.projectId)).map((job) => job.day)]);
  return new Set(days.filter((day) => open.has(day) || (activity.has(day) && (!ranOn || day >= ranOn))));
}

/** 连续的几段日子（整理完的那几天按段去读）。 */
function runsOf(days: string[], all: string[]): { from: string; to: string }[] {
  const keep = new Set(days);
  const runs: { from: string; to: string }[] = [];
  let open: { from: string; to: string } | null = null;
  for (const day of all) {
    if (!keep.has(day)) {
      open = null;
      continue;
    }
    if (open) open.to = day;
    else runs.push(open = { from: day, to: day });
  }
  return runs;
}

export async function readBotRetro(query: BotRetroQuery): Promise<BotRetroResult> {
  const days = retroDaysBetween(query.since, query.until);
  if (!Array.isArray(days)) throw new Error(days.error);
  const activity = await activityOf(query.projectIds, days);
  const pending = await pendingDaysOf(query.projectIds, days, activity);
  const ready = days.filter((day) => !pending.has(day));

  const events = new Map<string, RetroEvent>();
  const decisions: RetroDecision[] = [];
  const refs: Record<string, RetroTaskRef> = {};
  let projects: RetroProjectRef[] = [];
  let truncated = false;
  for (const run of runsOf(ready, days)) {
    const base = { projectIds: query.projectIds, from: run.from, to: run.to, q: query.q };
    const [segment, chosen] = await Promise.all([readRetroEvents(base), readRetroDecisions(base)]);
    projects = segment.projects;
    truncated ||= segment.truncated;
    // 同一件事跨了好几段：经过并在一起。
    for (const event of segment.events) {
      const seen = events.get(event.key);
      events.set(event.key, seen ? { ...seen, days: { ...seen.days, ...event.days } } : event);
    }
    decisions.push(...chosen.decisions);
    Object.assign(refs, segment.tasks, chosen.tasks);
  }

  const terms = retroTerms(query.q);
  const fallback = [...pending].map((day) => {
    const all = activity.get(day) ?? [];
    const matched = terms.length ? all.filter((task) => retroHits(task.title, terms)) : all;
    return { day, tasks: matched.slice(0, FALLBACK_MAX), truncated: matched.length > FALLBACK_MAX };
  });
  return {
    since: query.since, until: query.until, readyDays: ready, pendingDays: [...pending],
    note: pending.size ? `${[...pending].join("、")} 的回顾还没整理完，这几天以下按任务列（fallback），回答时要跟用户说明这一点。` : null,
    events: [...events.values()].sort(compareRetroEvents),
    decisions: decisions.sort((a, b) => b.day.localeCompare(a.day) || b.time.localeCompare(a.time)),
    tasks: refs, projects, truncated, fallback,
  };
}
