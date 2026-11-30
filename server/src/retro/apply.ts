// 记步骤那一批的落库：把模型归好的几项写到事上，顺手记候选决策、标脏那一天、记账。
//
// 一批一个事务：事、那天的经过、挂的任务、候选决策、记账表同生共死。中途出错整批回滚，
// 这几个回合就还在「没整理」里，下次再来 —— 不会出现「账记了、事没写上」的半截。
import { and, eq, inArray, sql } from "drizzle-orm";
import { localDay, type RetroStep } from "@navi/shared/retro";
import { db } from "../db/index.js";
import { projects, retroDays, retroDecisions, retroEventDays, retroEventTasks, retroEvents, retroUnits } from "../db/schema.js";
import { id, now } from "../util.js";
import { retroNowIso } from "./clock.js";
import { interleave, projectIndex, similarEvents } from "./match.js";
import type { ContextEvent } from "./prompts.js";
import type { RetroUnit } from "./units.js";
import type { StepItem, StepOutput } from "./validate.js";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Writer = typeof db | Tx;

export const parseSteps = (raw: string): RetroStep[] => {
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value) ? value as RetroStep[] : [];
  } catch {
    return [];
  }
};

/** 同一天的两份步骤并到一起：按时间排，同一时刻同一句的只留一份。 */
export function mergeSteps(a: readonly RetroStep[], b: readonly RetroStep[]): RetroStep[] {
  const seen = new Set<string>();
  return [...a, ...b]
    .filter((step) => {
      const k = `${step.time}|${step.text}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((x, y) => (x.time < y.time ? -1 : x.time > y.time ? 1 : 0));
}

export const shiftDay = (day: string, delta: number): string => {
  const d = new Date(`${day}T12:00:00`);
  d.setDate(d.getDate() + delta);
  return localDay(d);
};

const OPEN_STATES = new Set(["moving", "stuck"]);
export const MAX_CONTEXT = 40;
/** 按词补查时至多补几件。 */
export const MAX_FOUND = 15;

/**
 * 给模型看的「这个项目里可能接得上的事」。四路候选轮流各取一件、去重，至多 40 件（match.ts 的 interleave，
 * 哪一路都不能把别的路挤光）：
 *   ① 内容最像的（拿这批对话的字面跟项目里每一件事比，不论多久没动、挂在哪条任务上）；
 *   ② 还没了结的事（moving / stuck）；
 *   ③ 这条任务以前归过的事；
 *   ④ 跟这批回合所在日子前后十天有交集的事。
 * `found` = 模型按词补查到的那几件（batch.ts），排在最前、不占轮流的名额。
 * 列出来的只是一部分：提示词明说，并给模型补查的口子（lookup），不让它把没列出来当成「没有」。
 *
 * 这批比某件事已知的最近一天还早时（补历史、重整以前某天），把那之后几天的那句也带上（`later`），
 * 模型写这几天的经过时知道后来怎样了。
 */
export async function contextEvents(
  projectId: string,
  taskId: string,
  days: readonly string[],
  opts: { text: string; found?: readonly string[] },
): Promise<{ events: ContextEvent[]; refs: Map<string, string> }> {
  const sorted = [...days].sort();
  const index = await projectIndex(projectId);
  const linkedKeys = new Set((await db.select({ key: retroEventTasks.eventKey }).from(retroEventTasks).where(eq(retroEventTasks.taskId, taskId)))
    .map((row) => row.key));
  const recent = [...index].sort((a, b) => b.row.lastDay.localeCompare(a.row.lastDay) || b.row.updatedAt.localeCompare(a.row.updatedAt));
  const lo = shiftDay(sorted[0]!, -10);
  const hi = shiftDay(sorted.at(-1)!, 10);
  const foundKeys = new Set(opts.found ?? []);
  const found = recent.filter((e) => foundKeys.has(e.row.key)).slice(0, MAX_FOUND);
  const rest = interleave([
    similarEvents(index, opts.text, MAX_CONTEXT, foundKeys),
    recent.filter((e) => OPEN_STATES.has(e.row.state)),
    recent.filter((e) => linkedKeys.has(e.row.key)),
    recent.filter((e) => e.row.lastDay >= lo && e.row.firstDay <= hi),
  ].map((route) => route.filter((e) => !foundKeys.has(e.row.key))), MAX_CONTEXT - found.length);
  const refs = new Map<string, string>();
  const events = [...found, ...rest].map(({ row, gists }, i): ContextEvent => {
    const ref = `E${i + 1}`;
    refs.set(ref, row.key);
    return {
      ref,
      title: row.title,
      summary: row.summary,
      state: row.state,
      lastDay: row.lastDay,
      lastGist: gists.find((d) => d.day === row.lastDay)?.gist ?? "",
      dayGists: Object.fromEntries(gists.filter((d) => days.includes(d.day)).map((d) => [d.day, d.gist])),
      later: gists.filter((d) => d.day > sorted.at(-1)!).slice(0, 5),
      ...(foundKeys.has(row.key) ? { found: true } : {}),
    };
  });
  return { events, refs };
}

export async function markDayDirty(writer: Writer, projectId: string, day: string): Promise<void> {
  await writer.insert(retroDays).values({ projectId, day, dirty: true, consolidatedAt: null })
    .onConflictDoUpdate({ target: [retroDays.projectId, retroDays.day], set: { dirty: true } });
}

/**
 * 记账：这几个回合整理过了（结果是 status）。已经记过的不动（认第一次）—— 只有上次记成 unreadable 的
 * （正文没读出来，units.ts 过一阵再拿出来）这次照实改写。
 * 项目已经删了的不记：整理在等模型的那一阵项目可能被删，删除链清过之后再写进来就是找不到主人的行。
 */
export async function ledgerUnits(
  writer: Writer,
  units: readonly RetroUnit[],
  status: "done" | "skipped" | "failed" | "unreadable",
  day: (at: string) => string,
  opts: { note?: string | null; eventOf?: (unit: RetroUnit) => string | null } = {},
): Promise<void> {
  const projectIds = [...new Set(units.map((unit) => unit.projectId))];
  const alive = projectIds.length
    ? new Set((await writer.select({ id: projects.id }).from(projects).where(inArray(projects.id, projectIds))).map((row) => row.id))
    : new Set<string>();
  const rows = units.filter((unit) => alive.has(unit.projectId));
  if (!rows.length) return;
  const processedAt = retroNowIso();
  await writer.insert(retroUnits).values(rows.map((unit) => ({
    key: unit.key, taskId: unit.taskId, projectId: unit.projectId, at: unit.at, day: day(unit.at),
    status, eventKey: opts.eventOf?.(unit) ?? null, note: opts.note ?? null, processedAt,
  }))).onConflictDoUpdate({
    target: retroUnits.key,
    set: { status: sql`excluded.status`, eventKey: sql`excluded.event_key`, note: sql`excluded.note`, processedAt: sql`excluded.processed_at` },
    setWhere: sql`${retroUnits.status} = 'unreadable'`,
  });
}

/** 这天的经过：步骤一律并进去；那天那句（gist / open）只有更晚的事实才改得动。 */
async function upsertDay(tx: Tx, eventKey: string, item: StepItem, taskId: string, factAt: string, stamp: string): Promise<void> {
  const fresh: RetroStep[] = item.steps.map((step) => ({ time: step.time, who: step.who, text: step.text, task: taskId }));
  const existing = (await tx.select().from(retroEventDays)
    .where(and(eq(retroEventDays.eventKey, eventKey), eq(retroEventDays.day, item.day)))).at(0);
  const steps = JSON.stringify(mergeSteps(existing ? parseSteps(existing.steps) : [], fresh));
  if (!existing) {
    await tx.insert(retroEventDays).values({ eventKey, day: item.day, gist: item.gist, open: item.open, steps, factAt, updatedAt: stamp });
    return;
  }
  const newer = factAt >= existing.factAt;
  await tx.update(retroEventDays).set({
    steps, updatedAt: stamp, ...(newer ? { gist: item.gist, open: item.open, factAt } : {}),
  }).where(and(eq(retroEventDays.eventKey, eventKey), eq(retroEventDays.day, item.day)));
}

/**
 * 把一批的输出落库。返回动过的事（给通知用）。
 *
 * 新旧按事实发生的时刻认（`fact_at`，这一项那天的回合里最晚的收尾时刻），不按整理先后：补历史、
 * 重整以前某天、同一天倒着补的那几批，都是后整理更早的事实。它们可以往经过里添步骤，但改不动事的
 * 状态、来龙去脉，也改不动那天已经由更晚事实写下的那句 —— 改了就是拿旧事实抹掉已知的后续结果。
 * 来龙去脉要把这段更早的经过补进去，交给那件事最近一天的每日收口（它看得到每一天）：把那天标脏。
 */
export async function applyStepOutput(input: {
  projectId: string;
  taskId: string;
  units: readonly RetroUnit[];
  output: StepOutput;
  refs: ReadonlyMap<string, string>;
  day: (at: string) => string;
}): Promise<string[]> {
  const { projectId, taskId, units, output, refs, day } = input;
  const stamp = now();
  const factOf = (d: string) => units.filter((unit) => day(unit.at) === d).map((unit) => unit.at).sort().at(-1) ?? units.at(-1)!.at;
  return db.transaction(async (tx) => {
    // 整理到一半项目被删了：什么都不写（连记账也不留，不然就是一堆找不到主人的行）。
    if (!(await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId))).length) return [];
    if (output.skip) {
      await ledgerUnits(tx, units, "skipped", day, { note: "模型判断没有可记的进展" });
      return [];
    }
    const keyOf = new Map<string, string>();
    for (const item of output.items) {
      let key = refs.get(item.event) ?? keyOf.get(item.event);
      const current = key ? (await tx.select().from(retroEvents).where(eq(retroEvents.key, key))).at(0) : undefined;
      const factAt = factOf(item.day);
      if (!current) {
        key = id();
        await tx.insert(retroEvents).values({
          key, projectId, title: item.title, summary: item.summary, state: item.state,
          firstDay: item.day, lastDay: item.day, mergedInto: null, factAt, createdAt: stamp, updatedAt: stamp,
        });
      } else {
        const newer = factAt >= current.factAt;
        await tx.update(retroEvents).set({
          ...(newer ? { summary: item.summary, state: item.state, factAt } : {}),
          firstDay: current.firstDay < item.day ? current.firstDay : item.day,
          lastDay: current.lastDay > item.day ? current.lastDay : item.day,
          updatedAt: stamp,
        }).where(eq(retroEvents.key, current.key));
        if (!newer) await markDayDirty(tx, projectId, current.lastDay);
      }
      keyOf.set(item.event, key!);
      await upsertDay(tx, key!, item, taskId, factAt, stamp);
      await tx.insert(retroEventTasks).values({ eventKey: key!, taskId }).onConflictDoNothing();
      await markDayDirty(tx, projectId, item.day);
    }
    if (output.decisions.length) {
      await tx.insert(retroDecisions).values(output.decisions.map((d) => ({
        id: id(), projectId, eventKey: keyOf.get(d.event)!, taskId, day: d.day, time: d.time, who: d.who,
        decision: d.decision, why: d.why, instead: d.instead, status: "candidate", createdAt: stamp,
      })));
    }
    // 每个回合记到它那天的那一项上（同一天归了几件事就记第一件）。
    const eventOf = (unit: RetroUnit) => {
      const item = output.items.find((i) => i.day === day(unit.at)) ?? output.items[0]!;
      return keyOf.get(item.event) ?? null;
    };
    await ledgerUnits(tx, units, "done", day, { eventOf });
    return [...new Set(keyOf.values())];
  });
}
