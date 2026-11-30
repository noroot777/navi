// 记步骤那一批的落库：把模型归好的几项写到事上，顺手记候选决策、标脏那一天、记账。
//
// 一批一个事务：事、那天的经过、挂的任务、候选决策、记账表同生共死。中途出错整批回滚，
// 这几个回合就还在「没整理」里，下次再来 —— 不会出现「账记了、事没写上」的半截。
import { and, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import { localDay, type RetroStep } from "@navi/shared/retro";
import { db } from "../db/index.js";
import { retroDays, retroDecisions, retroEventDays, retroEventTasks, retroEvents, retroUnits } from "../db/schema.js";
import { id, now } from "../util.js";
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

/**
 * 给模型看的「这个项目近期的事」：跟这批回合所在日子前后十天有交集、没被并走的，最近的在前，至多 20 件。
 * 补历史时同样按那批回合的日子取，所以看到的是「那时候」前后在做的事。
 */
export async function contextEvents(projectId: string, days: readonly string[]): Promise<{ events: ContextEvent[]; refs: Map<string, string> }> {
  const sorted = [...days].sort();
  const rows = await db.select().from(retroEvents).where(and(
    eq(retroEvents.projectId, projectId),
    isNull(retroEvents.mergedInto),
    gte(retroEvents.lastDay, shiftDay(sorted[0]!, -10)),
    lte(retroEvents.firstDay, shiftDay(sorted.at(-1)!, 10)),
  )).orderBy(sql`${retroEvents.lastDay} desc`, sql`${retroEvents.updatedAt} desc`).limit(20);
  const keys = rows.map((row) => row.key);
  const dayRows = keys.length
    ? await db.select({ eventKey: retroEventDays.eventKey, day: retroEventDays.day, gist: retroEventDays.gist })
      .from(retroEventDays).where(inArray(retroEventDays.eventKey, keys))
    : [];
  const refs = new Map<string, string>();
  const events = rows.map((row, index): ContextEvent => {
    const ref = `E${index + 1}`;
    refs.set(ref, row.key);
    const mine = dayRows.filter((d) => d.eventKey === row.key);
    return {
      ref,
      title: row.title,
      summary: row.summary,
      state: row.state,
      lastDay: row.lastDay,
      lastGist: mine.find((d) => d.day === row.lastDay)?.gist ?? "",
      dayGists: Object.fromEntries(mine.filter((d) => days.includes(d.day)).map((d) => [d.day, d.gist])),
    };
  });
  return { events, refs };
}

export async function markDayDirty(writer: Writer, projectId: string, day: string): Promise<void> {
  await writer.insert(retroDays).values({ projectId, day, dirty: true, consolidatedAt: null })
    .onConflictDoUpdate({ target: [retroDays.projectId, retroDays.day], set: { dirty: true } });
}

/** 记账：这几个回合整理过了（结果是 status）。已经记过的不动（认第一次）。 */
export async function ledgerUnits(
  writer: Writer,
  units: readonly RetroUnit[],
  status: "done" | "skipped" | "failed",
  day: (at: string) => string,
  opts: { note?: string | null; eventOf?: (unit: RetroUnit) => string | null } = {},
): Promise<void> {
  if (!units.length) return;
  const processedAt = now();
  await writer.insert(retroUnits).values(units.map((unit) => ({
    key: unit.key, taskId: unit.taskId, projectId: unit.projectId, at: unit.at, day: day(unit.at),
    status, eventKey: opts.eventOf?.(unit) ?? null, note: opts.note ?? null, processedAt,
  }))).onConflictDoNothing();
}

async function upsertDay(tx: Tx, eventKey: string, item: StepItem, taskId: string, stamp: string): Promise<void> {
  const fresh: RetroStep[] = item.steps.map((step) => ({ time: step.time, who: step.who, text: step.text, task: taskId }));
  const existing = (await tx.select().from(retroEventDays)
    .where(and(eq(retroEventDays.eventKey, eventKey), eq(retroEventDays.day, item.day)))).at(0);
  const steps = mergeSteps(existing ? parseSteps(existing.steps) : [], fresh);
  await tx.insert(retroEventDays).values({
    eventKey, day: item.day, gist: item.gist, open: item.open, steps: JSON.stringify(steps), updatedAt: stamp,
  }).onConflictDoUpdate({
    target: [retroEventDays.eventKey, retroEventDays.day],
    set: { gist: item.gist, open: item.open, steps: JSON.stringify(steps), updatedAt: stamp },
  });
}

/**
 * 把一批的输出落库。返回动过的事（给通知用）。
 * 比那件事最近一天还早的（补历史、重新整理以前某天），不拿它改事的状态：状态说的是「现在」。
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
  return db.transaction(async (tx) => {
    if (output.skip) {
      await ledgerUnits(tx, units, "skipped", day, { note: "模型判断没有可记的进展" });
      return [];
    }
    const keyOf = new Map<string, string>();
    for (const item of output.items) {
      let key = refs.get(item.event) ?? keyOf.get(item.event);
      const current = key ? (await tx.select().from(retroEvents).where(eq(retroEvents.key, key))).at(0) : undefined;
      if (!current) {
        key = id();
        await tx.insert(retroEvents).values({
          key, projectId, title: item.title, summary: item.summary, state: item.state,
          firstDay: item.day, lastDay: item.day, mergedInto: null, createdAt: stamp, updatedAt: stamp,
        });
      } else {
        const later = current.lastDay > item.day;
        await tx.update(retroEvents).set({
          summary: item.summary,
          ...(later ? {} : { state: item.state }),
          firstDay: current.firstDay < item.day ? current.firstDay : item.day,
          lastDay: later ? current.lastDay : item.day,
          updatedAt: stamp,
        }).where(eq(retroEvents.key, current.key));
      }
      keyOf.set(item.event, key!);
      await upsertDay(tx, key!, item, taskId, stamp);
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
