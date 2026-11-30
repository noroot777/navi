// 工作回顾的后台整理：一条串行队列，一次只做一件事。每一步按这个先后挑活：
//
//   ① 排着的「重新整理某一天」（用户点的，最先）；
//   ② 现在的回合：任务空闲了约两分钟的（连发几句不被切碎），或者用户要求「先把没整理的处理掉」；
//   ③ 每日收口：过了本地零点之后第一次空闲时，把标脏的前些天按项目收一遍；跑完把日子记进库；
//   ④ 补历史：本功能上线之前的回合，从新到旧、隔一阵补一批。
//
// 队就是「回合减去记账表」（units.ts），这里只在内存里记几样无所谓丢的：正在整理几个、上一次补历史
// 是什么时候、退避到什么时候、排着的重整、最近一次失败。每日收口跑到哪天落库（retro_meta），重启
// 之后不重跑也不漏跑。
//
// 执行器起不来（不是输出不合格）就退避十分钟：这时候硬着头皮往下走，整个积压会被一口气标成失败。
import { eq } from "drizzle-orm";
import { localDay, type RetroStatus } from "@navi/shared/retro";
import { bus } from "../bus.js";
import { db } from "../db/index.js";
import { retroMeta } from "../db/schema.js";
import { now } from "../util.js";
import type { RetroModel } from "./ask.js";
import { processBatch } from "./batch.js";
import { consolidateDay, dirtyDays } from "./consolidate.js";
import { clearDay } from "./merge.js";
import { countPending, dayRange, pendingUnits, taskIdle, type RetroUnit } from "./units.js";
import { RetroOutputError } from "./validate.js";

export const RETRO_TIMING = {
  /** 任务最后一个回合收尾之后等多久再整理。 */
  idleMs: 120_000,
  /** 补历史两批之间至少隔多久。 */
  backfillGapMs: 90_000,
  /** 补历史往回补多少天（更早的不补，可以按天手动重新整理）。 */
  backfillDays: 60,
  /** 一批至多几个回合。 */
  batchUnits: 8,
  /** 执行器起不来时退避多久。 */
  backoffMs: 10 * 60_000,
};

let model: RetroModel | null = null;
let clock: () => number = () => Date.now();

/** 换掉整理模型和时钟（测试用假的；不调就是 CLI 执行器 + 真时钟）。 */
export function configureRetro(opts: { model?: RetroModel | null; now?: () => number }): void {
  if (opts.model !== undefined) model = opts.model;
  if (opts.now) clock = opts.now;
}

async function currentModel(): Promise<RetroModel> {
  if (model) return model;
  return (await import("./model.js")).cliRetroModel;
}

let working = 0;
let lastBackfillAt = 0;
let backoffUntil = 0;
let lastError: string | null = null;
/** 「先把没整理的处理掉」：收尾早于这一刻的现在回合，不等空闲。 */
let flushBefore: string | null = null;
const redoQueue: { projectId: string; day: string }[] = [];
/** 这一轮每日收口里已经试过（失败了）的，这一轮不再试。 */
const dailyTried = new Set<string>();

async function readMeta(key: string): Promise<string | null> {
  return (await db.select().from(retroMeta).where(eq(retroMeta.key, key))).at(0)?.value ?? null;
}

async function writeMeta(key: string, value: string): Promise<void> {
  await db.insert(retroMeta).values({ key, value }).onConflictDoUpdate({ target: retroMeta.key, set: { value } });
}

/** 本功能从什么时候开始记：第一次问到时落库，之前收尾的算历史。 */
async function since(): Promise<string> {
  const existing = await readMeta("since");
  if (existing) return existing;
  const value = new Date(clock()).toISOString();
  await db.insert(retroMeta).values({ key: "since", value }).onConflictDoNothing();
  return (await readMeta("since")) ?? value;
}

const historyFrom = () => new Date(clock() - RETRO_TIMING.backfillDays * 86_400_000).toISOString();

function publishStatus(): void {
  bus.publish({ type: "retro.status" });
}

async function run(units: RetroUnit[], history: boolean): Promise<void> {
  working = units.length;
  publishStatus();
  try {
    const result = await processBatch(await currentModel(), units, history);
    lastError = result.failed;
  } finally {
    working = 0;
    publishStatus();
  }
}

/** 同一条任务、从第一个起连着的那几个。 */
function sameTask(units: readonly RetroUnit[], taskId: string): RetroUnit[] {
  return units.filter((unit) => unit.taskId === taskId).slice(0, RETRO_TIMING.batchUnits);
}

async function redo(job: { projectId: string; day: string }): Promise<void> {
  const today = localDay(clock());
  const touched = await db.transaction((tx) => clearDay(tx, job.projectId, job.day, now()));
  if (touched.length) bus.publish({ type: "retro.updated", projectId: job.projectId });
  const range = dayRange(job.day);
  for (;;) {
    const units = await pendingUnits({ projectId: job.projectId, from: range.from, to: range.to, order: "asc" });
    if (!units.length) break;
    await run(sameTask(units, units[0]!.taskId), job.day < today);
  }
  if (job.day < today) await consolidate(job.projectId, job.day);
}

async function consolidate(projectId: string, day: string): Promise<void> {
  working = 1;
  publishStatus();
  try {
    const changed = await consolidateDay(await currentModel(), projectId, day);
    if (changed.length) bus.publish({ type: "retro.updated", projectId });
  } catch (error) {
    if (!(error instanceof RetroOutputError)) throw error;
    // 不清脏标记：明天的收口再试一次。
    lastError = error.message;
    console.warn(`[navi] 工作回顾：${projectId} ${day} 的每日收口放弃（${error.message}）`);
  } finally {
    working = 0;
    publishStatus();
  }
}

export type RetroStepKind = "redo" | "live" | "daily" | "backfill" | "idle" | "backoff";

/** 做一件事就返回做的是哪一种；没有能做的返回 idle。测试一步步驱动它，线上由 `kickRetro` 连着调。 */
export async function retroStep(): Promise<RetroStepKind> {
  const nowMs = clock();
  if (nowMs < backoffUntil) return "backoff";
  try {
    return await step(nowMs);
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error);
    backoffUntil = nowMs + RETRO_TIMING.backoffMs;
    console.warn(`[navi] 工作回顾：整理模型没跑起来，${RETRO_TIMING.backoffMs / 60_000} 分钟后再试（${lastError}）`);
    publishStatus();
    return "backoff";
  }
}

async function step(nowMs: number): Promise<RetroStepKind> {
  if (redoQueue.length) {
    await redo(redoQueue[0]!);
    redoQueue.shift();
    return "redo";
  }

  const start = await since();
  const live = await pendingUnits({ from: start, order: "asc" });
  for (const taskId of new Set(live.map((unit) => unit.taskId))) {
    const units = sameTask(live, taskId);
    const flushing = !!flushBefore && units[0]!.at <= flushBefore;
    if (flushing || await taskIdle(taskId, nowMs, RETRO_TIMING.idleMs)) {
      await run(flushing ? units.filter((unit) => unit.at <= flushBefore!) : units, false);
      return "live";
    }
  }
  if (flushBefore) {
    flushBefore = null;
    publishStatus();
  }

  const today = localDay(nowMs);
  const ranOn = await readMeta("daily_ran_on");
  if (!ranOn || ranOn < today) {
    const next = (await dirtyDays(today)).find((d) => !dailyTried.has(`${d.projectId}:${d.day}`));
    if (next) {
      dailyTried.add(`${next.projectId}:${next.day}`);
      await consolidate(next.projectId, next.day);
      return "daily";
    }
    dailyTried.clear();
    await writeMeta("daily_ran_on", today);
    await writeMeta("daily_ran_at", new Date(nowMs).toISOString());
    publishStatus();
    return "daily";
  }

  if (nowMs - lastBackfillAt >= RETRO_TIMING.backfillGapMs) {
    const history = await pendingUnits({ from: historyFrom(), to: start, order: "desc", limit: 50 });
    const newest = history[0];
    if (newest) {
      lastBackfillAt = nowMs;
      const batch = history
        .filter((unit) => unit.taskId === newest.taskId && localDay(unit.at) === localDay(newest.at))
        .slice(0, RETRO_TIMING.batchUnits)
        .reverse();
      await run(batch, true);
      return "backfill";
    }
  }
  return "idle";
}

export async function retroStatus(): Promise<RetroStatus> {
  const start = await since();
  const [pending, backlog, dailyRanAt] = await Promise.all([
    countPending({ from: start }),
    countPending({ from: historyFrom(), to: start }),
    readMeta("daily_ran_at"),
  ]);
  return { pending, working, backlog, dailyRanAt, redo: [...redoQueue], lastError };
}

/** 「先把没整理的处理掉」：现在这一刻之前收尾的回合不再等空闲。也顺手解除退避（用户在等）。 */
export function requestRetroFlush(): void {
  flushBefore = new Date(clock()).toISOString();
  backoffUntil = 0;
  kickRetro();
}

/** 排一次「重新整理某项目某一天」。同一天已经排着就不重复排。 */
export function requestRetroRedo(projectId: string, day: string): void {
  if (!redoQueue.some((job) => job.projectId === projectId && job.day === day)) redoQueue.push({ projectId, day });
  backoffUntil = 0;
  publishStatus();
  kickRetro();
}

let loop: Promise<void> | null = null;

/** 叫醒整理循环：已经在跑就什么都不做（它会一直做到没活可做）。 */
export function kickRetro(): void {
  if (loop) return;
  loop = (async () => {
    for (;;) {
      const kind = await retroStep();
      if (kind === "idle" || kind === "backoff") return;
    }
  })().catch((error) => console.error("[navi] 工作回顾整理循环出错:", error)).finally(() => { loop = null; });
}

/** 等当前这一圈跑完（测试用）。 */
export async function retroSettled(): Promise<void> {
  await loop;
}
