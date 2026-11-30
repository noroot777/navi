// 每日收口：一个项目的一天。白天是一段段对话分开整理的，难免把同一件事拆成好几件、步骤记得零碎；
// 收口把那天有动静的事一起给模型看：合并重复、重写来龙去脉、定状态、把那天的经过压到 2–6 步，
// 再从白天标出的候选里挑出真正的关键决策。
//
// 只处理标脏的日子（retro_days.dirty），收完清掉；补历史晚到的步骤会把那天重新标脏。
// 「什么时候跑」不归这里管（worker.ts：每天过了零点之后第一次空闲）。
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { RetroStep } from "@navi/shared/retro";
import { db } from "../db/index.js";
import { projects, retroDays, retroDecisions, retroEventDays, retroEventTasks, retroEvents, tasks } from "../db/schema.js";
import { id, now } from "../util.js";
import { parseSteps } from "./apply.js";
import { askJson, type RetroModel } from "./ask.js";
import { mergeEventInto } from "./merge.js";
import { consolidatePrompt, type ConsolidateCandidate, type ConsolidateEvent } from "./prompts.js";
import { parseConsolidateOutput } from "./validate.js";

/** 标脏、早于 `beforeDay` 的那些（项目, 天），老的在前。项目已经删了的不算（删项目时本该一起清掉，见 merge.ts 的 deleteProjectRetro）。 */
export async function dirtyDays(beforeDay: string): Promise<{ projectId: string; day: string }[]> {
  const rows = await db.select({ projectId: retroDays.projectId, day: retroDays.day }).from(retroDays)
    .innerJoin(projects, eq(projects.id, retroDays.projectId))
    .where(eq(retroDays.dirty, true));
  return rows.filter((row) => row.day < beforeDay).sort((a, b) => a.day.localeCompare(b.day) || a.projectId.localeCompare(b.projectId));
}

async function markClean(projectId: string, day: string): Promise<void> {
  await db.update(retroDays).set({ dirty: false, consolidatedAt: now() })
    .where(and(eq(retroDays.projectId, projectId), eq(retroDays.day, day)));
}

/**
 * 收口一个项目的一天。返回动过的事；那天没有经过就直接清掉脏标记。
 *
 * 收的要是某件事以前的某一天（它后来还有经过），只理那天的经过；事的标题、来龙去脉、状态说的是「到现在为止」，
 * 不拿以前某天的收口去改（同 apply.ts 的 fact_at 判据）。模型照样看得到之后几天（after），写那天时知道后来怎样了。
 */
export async function consolidateDay(model: RetroModel, projectId: string, day: string): Promise<string[]> {
  const rows = await db.select({ event: retroEvents, dayRow: retroEventDays })
    .from(retroEventDays)
    .innerJoin(retroEvents, eq(retroEvents.key, retroEventDays.eventKey))
    .where(and(eq(retroEvents.projectId, projectId), eq(retroEventDays.day, day), isNull(retroEvents.mergedInto)));
  if (!rows.length) {
    await markClean(projectId, day);
    return [];
  }
  const keys = rows.map((row) => row.event.key);
  const [otherDays, links, candidates, project] = await Promise.all([
    db.select({ eventKey: retroEventDays.eventKey, day: retroEventDays.day, gist: retroEventDays.gist })
      .from(retroEventDays).where(inArray(retroEventDays.eventKey, keys)),
    db.select({ eventKey: retroEventTasks.eventKey, taskId: retroEventTasks.taskId, title: tasks.title, status: tasks.status })
      .from(retroEventTasks).leftJoin(tasks, eq(tasks.id, retroEventTasks.taskId)).where(inArray(retroEventTasks.eventKey, keys)),
    db.select().from(retroDecisions).where(and(eq(retroDecisions.projectId, projectId), eq(retroDecisions.day, day), eq(retroDecisions.status, "candidate"))),
    db.select({ name: projects.name }).from(projects).where(eq(projects.id, projectId)),
  ]);

  // 编号：事 E1…，任务 T1…（步骤里出现过的、挂在事上的都编进来）。
  const refOf = new Map(keys.map((key, i) => [key, `E${i + 1}`]));
  const keyOf = new Map([...refOf].map(([key, ref]) => [ref, key]));
  const taskRef = new Map<string, string>();
  const tref = (taskId: string | null) => {
    if (!taskId) return null;
    if (!taskRef.has(taskId)) taskRef.set(taskId, `T${taskRef.size + 1}`);
    return taskRef.get(taskId)!;
  };
  const daySteps = new Map(rows.map((row) => [row.event.key, parseSteps(row.dayRow.steps)]));
  const events: ConsolidateEvent[] = rows.map(({ event, dayRow }) => ({
    ref: refOf.get(event.key)!,
    title: event.title,
    summary: event.summary,
    state: event.state,
    before: otherDays.filter((d) => d.eventKey === event.key && d.day < day).sort((a, b) => a.day.localeCompare(b.day))
      .slice(-10).map((d) => ({ day: d.day, gist: d.gist })),
    after: otherDays.filter((d) => d.eventKey === event.key && d.day > day).sort((a, b) => a.day.localeCompare(b.day))
      .slice(0, 5).map((d) => ({ day: d.day, gist: d.gist })),
    gist: dayRow.gist,
    open: dayRow.open,
    steps: daySteps.get(event.key)!.map((step) => ({ time: step.time, who: step.who, text: step.text, task: tref(step.task) })),
    tasks: links.filter((l) => l.eventKey === event.key).map((l) => ({ ref: tref(l.taskId)!, title: l.title ?? "（已删除）", status: l.status ?? "deleted" })),
  }));
  const cands: ConsolidateCandidate[] = candidates.filter((c) => refOf.has(c.eventKey)).map((c) => ({
    event: refOf.get(c.eventKey)!, time: c.time, who: c.who, decision: c.decision, why: c.why, instead: c.instead, task: tref(c.taskId),
  }));
  const taskOf = new Map([...taskRef].map(([taskId, ref]) => [ref, taskId]));

  const prompt = consolidatePrompt({ projectName: project.at(0)?.name ?? projectId, day, events, candidates: cands });
  const output = await askJson(model, prompt, (raw) => parseConsolidateOutput(raw, new Set(keyOf.keys()), new Set(taskOf.keys()), day));

  const stamp = now();
  const survivor = new Map<string, string>();
  for (const m of output.merge) for (const from of m.from) survivor.set(keyOf.get(from)!, keyOf.get(m.into)!);
  const resolve = (key: string) => survivor.get(key) ?? key;
  await db.transaction(async (tx) => {
    for (const [from, into] of survivor) await mergeEventInto(tx, from, into, stamp);
    for (const e of output.events) {
      const key = keyOf.get(e.event)!;
      // 步骤没说出自哪条任务的，认这件事这天原来步骤里第一条任务。
      const fallback = daySteps.get(key)?.find((step) => step.task)?.task ?? null;
      const steps: RetroStep[] = e.steps.map((step) => ({ time: step.time, who: step.who, text: step.text, task: (step.task && taskOf.get(step.task)) || fallback }))
        .sort((a, b) => a.time.localeCompare(b.time));
      const current = (await tx.select({ lastDay: retroEvents.lastDay }).from(retroEvents).where(eq(retroEvents.key, key))).at(0);
      if (current && day >= current.lastDay) {
        await tx.update(retroEvents).set({ title: e.title, summary: e.summary, state: e.state, updatedAt: stamp }).where(eq(retroEvents.key, key));
      }
      await tx.update(retroEventDays).set({ gist: e.gist, open: e.open, steps: JSON.stringify(steps), updatedAt: stamp })
        .where(and(eq(retroEventDays.eventKey, key), eq(retroEventDays.day, day)));
    }
    // 收口挑出的决策整份替换这一天的；候选留着（这天再被标脏、重新收口时还要拿来挑）。
    await tx.delete(retroDecisions).where(and(eq(retroDecisions.projectId, projectId), eq(retroDecisions.day, day), eq(retroDecisions.status, "kept")));
    if (output.decisions.length) {
      await tx.insert(retroDecisions).values(output.decisions.map((d) => ({
        id: id(), projectId, eventKey: resolve(keyOf.get(d.event)!),
        taskId: (d.task && taskOf.get(d.task)) || daySteps.get(keyOf.get(d.event)!)?.find((step) => step.task)?.task || null,
        day, time: d.time, who: d.who, decision: d.decision, why: d.why, instead: d.instead, status: "kept", createdAt: stamp,
      })));
    }
    await tx.update(retroDays).set({ dirty: false, consolidatedAt: stamp })
      .where(and(eq(retroDays.projectId, projectId), eq(retroDays.day, day)));
  });
  return [...new Set(keys.map(resolve))];
}
