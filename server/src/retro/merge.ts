// 改结构的几件事：把一件事并进另一件（每日收口合并重复时用），把某个项目某一天整理出来的东西清掉
// 重来（「重新整理某一天」），删项目时整份收掉。前两件只在调用方给的事务里做，不自己开事务。
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db/index.js";
import { retroDays, retroDecisions, retroEventDays, retroEventTasks, retroEvents, retroRedo, retroUnits } from "../db/schema.js";
import { markDayDirty, mergeSteps, parseSteps } from "./apply.js";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * 按剩下的经过重算一件事的起止日子和事实时刻（剩下几天里最晚的那份）；一天都不剩就整件删掉（连挂的任务、
 * 决策）。返回它还在不在。
 *
 * 事实时刻跟内容是一对（schema-retro.ts 头部）：清掉的那天要是撑着现状的那天（事实时刻因此降了），
 * 状态和来龙去脉就没了依据 —— 时刻照降（留着旧值会挡住重建出来的同一批事实），同时把剩下的最后一天
 * 标脏，让那天的收口按剩下的经过重写现状；重整要是又把那天建回来，重建那一批会按事实时刻直接改写。
 */
async function refreshSpan(tx: Tx, key: string, stamp: string): Promise<boolean> {
  const rows = await tx.select({ day: retroEventDays.day, factAt: retroEventDays.factAt }).from(retroEventDays)
    .where(eq(retroEventDays.eventKey, key));
  const days = rows.map((row) => row.day).sort();
  if (!days.length) {
    await tx.delete(retroEventTasks).where(eq(retroEventTasks.eventKey, key));
    await tx.delete(retroDecisions).where(eq(retroDecisions.eventKey, key));
    await tx.delete(retroEvents).where(eq(retroEvents.key, key));
    return false;
  }
  const event = (await tx.select().from(retroEvents).where(eq(retroEvents.key, key))).at(0)!;
  const factAt = rows.map((row) => row.factAt).sort().at(-1)!;
  await tx.update(retroEvents).set({ firstDay: days[0]!, lastDay: days.at(-1)!, factAt, updatedAt: stamp }).where(eq(retroEvents.key, key));
  if (factAt < event.factAt) await markDayDirty(tx, event.projectId, days.at(-1)!);
  return true;
}

/**
 * 把 `from` 并进 `into`：经过逐天挪过去、挂的任务、决策、记账一并改指 `into`。`from` 本身留一行、
 * 标上 `merged_into`，读端不再列它。
 *
 * 内容跟着事实时刻走，不只抬时刻（schema-retro.ts 头部）：同一天两边都有，步骤合在一起，那天那句和
 * 还悬着的取事实更晚的那份；整件事的状态和来龙去脉，`from` 的事实更晚就换成它的 —— 不然留下的那件会
 * 顶着「今天」的事实时刻、挂着昨天的旧状态，而更早的收口又因为它「已经有更晚的事实」改不动它。
 * 合并之后的来龙去脉还得把两边的经过写到一起：把留下那件的最后一天标脏，交给那天的收口重写。
 */
export async function mergeEventInto(tx: Tx, from: string, into: string, stamp: string): Promise<void> {
  const [source, target] = await Promise.all([from, into].map(async (key) =>
    (await tx.select().from(retroEvents).where(eq(retroEvents.key, key))).at(0)!));
  const fromDays = await tx.select().from(retroEventDays).where(eq(retroEventDays.eventKey, from));
  for (const row of fromDays) {
    const existing = (await tx.select().from(retroEventDays)
      .where(and(eq(retroEventDays.eventKey, into), eq(retroEventDays.day, row.day)))).at(0);
    if (existing) {
      const steps = mergeSteps(parseSteps(existing.steps), parseSteps(row.steps));
      const newer = row.factAt > existing.factAt ? row : existing;
      await tx.update(retroEventDays).set({
        steps: JSON.stringify(steps), gist: newer.gist, open: newer.open, factAt: newer.factAt, updatedAt: stamp,
      }).where(and(eq(retroEventDays.eventKey, into), eq(retroEventDays.day, row.day)));
      await tx.delete(retroEventDays).where(and(eq(retroEventDays.eventKey, from), eq(retroEventDays.day, row.day)));
    } else {
      await tx.update(retroEventDays).set({ eventKey: into }).where(and(eq(retroEventDays.eventKey, from), eq(retroEventDays.day, row.day)));
    }
  }
  if (source.factAt > target.factAt) {
    await tx.update(retroEvents).set({ summary: source.summary, state: source.state, factAt: source.factAt }).where(eq(retroEvents.key, into));
  }
  const tasks = await tx.select({ taskId: retroEventTasks.taskId }).from(retroEventTasks).where(eq(retroEventTasks.eventKey, from));
  if (tasks.length) await tx.insert(retroEventTasks).values(tasks.map((t) => ({ eventKey: into, taskId: t.taskId }))).onConflictDoNothing();
  await tx.delete(retroEventTasks).where(eq(retroEventTasks.eventKey, from));
  await tx.update(retroDecisions).set({ eventKey: into }).where(eq(retroDecisions.eventKey, from));
  await tx.update(retroUnits).set({ eventKey: into }).where(eq(retroUnits.eventKey, from));
  await tx.update(retroEvents).set({ mergedInto: into }).where(eq(retroEvents.mergedInto, from));
  await tx.update(retroEvents).set({ mergedInto: into, updatedAt: stamp }).where(eq(retroEvents.key, from));
  await refreshSpan(tx, into, stamp);
  const lastDay = (await tx.select({ lastDay: retroEvents.lastDay }).from(retroEvents).where(eq(retroEvents.key, into))).at(0)!.lastDay;
  await markDayDirty(tx, target.projectId, lastDay);
}

/**
 * 清掉某项目某一天整理出来的一切：那天的经过、那天的决策（候选和收口挑出的都清）、那天回合的记账。
 * 清完那些回合就又回到「没整理」里，按原样重新整理一遍；只在这一天有经过的事整件删掉。
 * 返回受影响的事。
 */
export async function clearDay(tx: Tx, projectId: string, day: string, stamp: string): Promise<string[]> {
  const keys = (await tx.select({ key: retroEvents.key }).from(retroEvents).where(eq(retroEvents.projectId, projectId)))
    .map((row) => row.key);
  const touched = keys.length
    ? (await tx.select({ key: retroEventDays.eventKey }).from(retroEventDays)
      .where(and(inArray(retroEventDays.eventKey, keys), eq(retroEventDays.day, day)))).map((row) => row.key)
    : [];
  if (touched.length) await tx.delete(retroEventDays).where(and(inArray(retroEventDays.eventKey, touched), eq(retroEventDays.day, day)));
  await tx.delete(retroDecisions).where(and(eq(retroDecisions.projectId, projectId), eq(retroDecisions.day, day)));
  await tx.delete(retroUnits).where(and(eq(retroUnits.projectId, projectId), eq(retroUnits.day, day)));
  for (const key of touched) {
    if (!(await refreshSpan(tx, key, stamp))) continue;
    // 挂的任务按剩下几天的步骤重算：只在这一天出现过的任务不该还挂在这件事上。
    const left = await tx.select({ steps: retroEventDays.steps }).from(retroEventDays).where(eq(retroEventDays.eventKey, key));
    const tasks = new Set(left.flatMap((row) => parseSteps(row.steps).map((step) => step.task)).filter((t): t is string => !!t));
    await tx.delete(retroEventTasks).where(eq(retroEventTasks.eventKey, key));
    if (tasks.size) await tx.insert(retroEventTasks).values([...tasks].map((taskId) => ({ eventKey: key, taskId }))).onConflictDoNothing();
  }
  await markDayDirty(tx, projectId, day);
  return touched;
}

/** 删项目时把它的工作回顾一起收掉（project-routes.ts 的删除链调）：留着的脏日子会让每日收口拿孤儿内容去调模型。 */
export async function deleteProjectRetro(projectId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const keys = (await tx.select({ key: retroEvents.key }).from(retroEvents).where(eq(retroEvents.projectId, projectId))).map((row) => row.key);
    if (keys.length) {
      await tx.delete(retroEventDays).where(inArray(retroEventDays.eventKey, keys));
      await tx.delete(retroEventTasks).where(inArray(retroEventTasks.eventKey, keys));
    }
    await tx.delete(retroEvents).where(eq(retroEvents.projectId, projectId));
    await tx.delete(retroDecisions).where(eq(retroDecisions.projectId, projectId));
    await tx.delete(retroUnits).where(eq(retroUnits.projectId, projectId));
    await tx.delete(retroDays).where(eq(retroDays.projectId, projectId));
    await tx.delete(retroRedo).where(eq(retroRedo.projectId, projectId));
  });
}
