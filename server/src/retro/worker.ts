// 工作回顾的后台整理：一条串行队列，一次只做一件事。每一步按这个先后挑活：
//
//   ① 排着的「重新整理某一天」（用户点的，最先；作业落库，见 redo.ts）。那天还有正文暂时读不到的回合时
//      作业留着、过一阵再接着做，先去做别的；
//   ② 现在的回合：任务空闲了约两分钟的（连发几句不被切碎），或者用户要求「先把没整理的处理掉」；
//   ③ 每日收口：过了本地零点之后第一次空闲时，把标脏的前些天按项目收一遍；跑完把日子记进库；
//   ④ 补历史：本功能上线之前的回合，从新到旧、隔一阵补一批，一直补到头。
//
// 队就是「回合减去记账表」（units.ts），这里只在内存里记几样无所谓丢的：正在整理哪个项目的几个、上一次
// 补历史是什么时候、退避到什么时候、谁要求了先处理掉、最近一次失败。每日收口跑到哪天、重整作业走到哪
// 一步都在库里，重启之后不重跑也不漏跑。
//
// 开到哪一档（设置项 retroMode，shared/src/retro.ts 的 RETRO_MODES）每一步现读：只整理新的跳过④，暂停跳过
// ②③④、连「先处理掉」也不认；①是用户自己点的，哪一档都照做。正在跑的那一批不强停 —— 切档那一刻它已经
// 在执行器里了，杀掉只会白花这一次调用、把回合记成失败；它跑完，下一步按新档位挑活，状态里 stopping 说清
// 「这一批做完就停」。停下不丢活：队是从库里算的，切回来照常补上。
//
// 执行器起不来（不是输出不合格）就退避十分钟：这时候硬着头皮往下走，整个积压会被一口气标成失败。
//
// 状态和「先处理掉」都按调用者看得见的项目裁（scope = null 表示不设限）：多人模式下别人的项目排着几个、
// 在重整哪天、因为什么失败，都不该让看不见那个项目的人知道，更不该让他催动那个项目的整理。
import { eq } from "drizzle-orm";
import { localDay, type RetroActivity, type RetroMode, type RetroStatus } from "@navi/shared/retro";
import { getAppSettings } from "../app-settings.js";
import { bus } from "../bus.js";
import { db } from "../db/index.js";
import { retroMeta } from "../db/schema.js";
import { now } from "../util.js";
import type { RetroModel } from "./ask.js";
import { retroNowMs, setRetroClock } from "./clock.js";
import { processBatch } from "./batch.js";
import { consolidateDay, dirtyDays } from "./consolidate.js";
import { clearDay } from "./merge.js";
import { finishRedo, markRedoCleared, queueRedo, redoJobs, type RedoJob } from "./redo.js";
import { countPending, dayRange, pendingTasks, pendingUnits, taskIdle, type RetroUnit } from "./units.js";
import { RetroOutputError } from "./validate.js";

export const RETRO_TIMING = {
  /** 任务最后一个回合收尾之后等多久再整理。 */
  idleMs: 120_000,
  /** 补历史两批之间至少隔多久。 */
  backfillGapMs: 90_000,
  /** 一批至多几个回合。 */
  batchUnits: 8,
  /** 执行器起不来时退避多久。 */
  backoffMs: 10 * 60_000,
  /** 正文没读出来的回合，隔多久再读一次。 */
  unreadableRetryMs: 30 * 60_000,
};

/** 看得见哪些项目；null = 不设限。 */
export type RetroScope = ReadonlySet<string> | null;

let model: RetroModel | null = null;
const clock = retroNowMs;

/** 换掉整理模型和时钟（测试用假的；不调就是 CLI 执行器 + 真时钟）。 */
export function configureRetro(opts: { model?: RetroModel | null; now?: () => number }): void {
  if (opts.model !== undefined) model = opts.model;
  if (opts.now) setRetroClock(opts.now);
}

async function currentModel(): Promise<RetroModel> {
  if (model) return model;
  return (await import("./model.js")).cliRetroModel;
}

type WorkKind = RetroActivity;
let working: { projectId: string; units: number; kind: WorkKind } | null = null;
let lastBackfillAt = 0;
let backoffUntil = 0;
/** 最近一次失败；projectId = null 是执行器本身的问题，不属于哪个项目。 */
let lastError: { projectId: string | null; message: string } | null = null;
/** 「先把没整理的处理掉」：项目（或 * = 全部）→ 收尾早于这一刻的现在回合不再等空闲。 */
const flushes = new Map<string, string>();
/** 这一轮每日收口里输出两次不合格的那几天，这一轮不再试（明天再试）。 */
const dailyTried = new Set<string>();
/** 重整作业那天还有正文暂时读不到的回合：等到这一刻再接着做（作业留在库里，不算做完）。 */
const redoWaitUntil = new Map<string, number>();
const jobId = (job: { projectId: string; day: string }) => `${job.projectId}:${job.day}`;

/** 某个项目的整理没跑起来（执行器起不来、超时）：带上项目，看得见这个项目的人才看得到原因。 */
class ProjectFailure extends Error {
  constructor(readonly projectId: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
  }
}

/** 包一层：抛出来的不是「输出不合格」，就记上是哪个项目的。 */
async function forProject<T>(projectId: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof RetroOutputError || error instanceof ProjectFailure) throw error;
    throw new ProjectFailure(projectId, error);
  }
}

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

const retryBefore = () => new Date(clock() - RETRO_TIMING.unreadableRetryMs).toISOString();

function publishStatus(): void {
  bus.publish({ type: "retro.status" });
}

/** 这一档还做不做这种活。重整是用户点的，哪一档都做。 */
function allowed(mode: RetroMode, kind: WorkKind): boolean {
  if (kind === "redo") return true;
  if (mode === "paused") return false;
  return kind !== "backfill" || mode === "all";
}

async function currentMode(): Promise<RetroMode> {
  return (await getAppSettings()).retroMode;
}

/** 档位和它的修订号，同一个事务里读（写的一侧也在一个事务里，app-settings.ts 的 writeAppSettingsPatch）。 */
async function modeSnapshot(): Promise<{ mode: RetroMode; revision: number }> {
  return db.transaction(async (tx) => {
    const mode = (await getAppSettings(tx)).retroMode;
    const row = (await tx.select().from(retroMeta).where(eq(retroMeta.key, "mode_revision"))).at(0);
    return { mode, revision: Number(row?.value ?? 0) || 0 };
  });
}

async function run(units: RetroUnit[], history: boolean, kind: WorkKind): Promise<void> {
  working = { projectId: units[0]!.projectId, units: units.length, kind };
  publishStatus();
  try {
    const result = await forProject(units[0]!.projectId, async () => processBatch(await currentModel(), units, history));
    lastError = result.failed ? { projectId: units[0]!.projectId, message: result.failed } : null;
  } finally {
    working = null;
    publishStatus();
  }
}

/** 同一条任务、从第一个起连着的那几个。 */
function sameTask(units: readonly RetroUnit[], taskId: string): RetroUnit[] {
  return units.filter((unit) => unit.taskId === taskId).slice(0, RETRO_TIMING.batchUnits);
}

/** 做一个重整作业。那天还有正文暂时读不到的回合时返回 false：作业留着，过一阵再接着做。 */
async function redo(job: RedoJob): Promise<boolean> {
  const today = localDay(clock());
  if (job.phase === "queued") {
    const touched = await db.transaction(async (tx) => {
      const keys = await clearDay(tx, job.projectId, job.day, now());
      await markRedoCleared(tx, job.projectId, job.day);
      return keys;
    });
    if (touched.length) bus.publish({ type: "retro.updated", projectId: job.projectId });
  }
  const range = dayRange(job.day);
  for (;;) {
    const units = await pendingUnits({ projectId: job.projectId, from: range.from, to: range.to, order: "asc", retryBefore: retryBefore() });
    if (!units.length) break;
    await run(sameTask(units, units[0]!.taskId), job.day < today, "redo");
  }
  // 上面只拿得到不在冷却里的；冷却里的（正文暂时读不到）也是这天的，没重建完就不算做完、也先不收口。
  if (await countPending({ projectId: job.projectId, from: range.from, to: range.to })) {
    redoWaitUntil.set(jobId(job), clock() + RETRO_TIMING.unreadableRetryMs);
    return false;
  }
  redoWaitUntil.delete(jobId(job));
  // 收口输出不合格时那天的脏标记留着，每日收口会再收；作业本身到这里算做完。
  if (job.day < today) await consolidate(job.projectId, job.day, "redo");
  await finishRedo(job.projectId, job.day);
  return true;
}

/** 收口一天。输出两次不合格返回 false（脏标记留着，明天再试）；执行器起不来照样抛。 */
async function consolidate(projectId: string, day: string, kind: WorkKind): Promise<boolean> {
  working = { projectId, units: 0, kind };
  publishStatus();
  try {
    const changed = await forProject(projectId, async () => consolidateDay(await currentModel(), projectId, day));
    if (changed.length) bus.publish({ type: "retro.updated", projectId });
    return true;
  } catch (error) {
    if (!(error instanceof RetroOutputError)) throw error;
    lastError = { projectId, message: error.message };
    console.warn(`[navi] 工作回顾：${projectId} ${day} 的每日收口放弃（${error.message}）`);
    return false;
  } finally {
    working = null;
    publishStatus();
  }
}

export type RetroStepKind = WorkKind | "idle" | "backoff";

/** 做一件事就返回做的是哪一种；没有能做的返回 idle。测试一步步驱动它，线上由 `kickRetro` 连着调。 */
export async function retroStep(): Promise<RetroStepKind> {
  const nowMs = clock();
  if (nowMs < backoffUntil) return "backoff";
  try {
    return await step(nowMs);
  } catch (error) {
    lastError = {
      projectId: error instanceof ProjectFailure ? error.projectId : null,
      message: error instanceof Error ? error.message : String(error),
    };
    backoffUntil = nowMs + RETRO_TIMING.backoffMs;
    console.warn(`[navi] 工作回顾：整理模型没跑起来，${RETRO_TIMING.backoffMs / 60_000} 分钟后再试（${lastError.message}）`);
    publishStatus();
    return "backoff";
  }
}

async function step(nowMs: number): Promise<RetroStepKind> {
  for (const job of await redoJobs()) {
    if ((redoWaitUntil.get(jobId(job)) ?? 0) > nowMs) continue;
    if (await redo(job)) return "redo";
  }

  const mode = await currentMode();
  if (mode === "paused") {
    // 暂停时「先处理掉」不认，也别攒到恢复之后再一口气兑现。
    if (flushes.size) {
      flushes.clear();
      publishStatus();
    }
    return "idle";
  }

  const start = await since();
  const retry = retryBefore();
  for (const task of await pendingTasks({ from: start, retryBefore: retry })) {
    const flushBefore = flushes.get("*") ?? flushes.get(task.projectId);
    const flushing = !!flushBefore && task.first <= flushBefore;
    if (!flushing && !await taskIdle(task.taskId, nowMs, RETRO_TIMING.idleMs)) continue;
    const units = sameTask(await pendingUnits({ taskId: task.taskId, from: start, order: "asc", retryBefore: retry }), task.taskId);
    if (!units.length) continue;
    await run(flushing ? units.filter((unit) => unit.at <= flushBefore!) : units, false, "live");
    return "live";
  }
  if (flushes.size) {
    flushes.clear();
    publishStatus();
  }

  const today = localDay(nowMs);
  const ranOn = await readMeta("daily_ran_on");
  if (!ranOn || ranOn < today) {
    const next = (await dirtyDays(today)).find((d) => !dailyTried.has(`${d.projectId}:${d.day}`));
    if (next) {
      // 只有输出不合格才算「这一轮试过了」；执行器起不来会抛出去退避，退避完接着收这一天。
      if (!await consolidate(next.projectId, next.day, "daily")) dailyTried.add(`${next.projectId}:${next.day}`);
      return "daily";
    }
    dailyTried.clear();
    await writeMeta("daily_ran_on", today);
    await writeMeta("daily_ran_at", new Date(nowMs).toISOString());
    publishStatus();
    return "daily";
  }

  if (allowed(mode, "backfill") && nowMs - lastBackfillAt >= RETRO_TIMING.backfillGapMs) {
    const history = await pendingUnits({ to: start, order: "desc", limit: 50, retryBefore: retry });
    const newest = history[0];
    if (newest) {
      lastBackfillAt = nowMs;
      const batch = history
        .filter((unit) => unit.taskId === newest.taskId && localDay(unit.at) === localDay(newest.at))
        .slice(0, RETRO_TIMING.batchUnits)
        .reverse();
      await run(batch, true, "backfill");
      return "backfill";
    }
  }
  return "idle";
}

const inScope = (scope: RetroScope, projectId: string | null) => scope === null || (projectId !== null && scope.has(projectId));

export async function retroStatus(scope: RetroScope): Promise<RetroStatus> {
  const start = await since();
  const projectIds = scope === null ? undefined : [...scope];
  const [pending, backlog, dailyRanAt, jobs, { mode, revision }] = await Promise.all([
    countPending({ from: start, projectIds }),
    countPending({ to: start, projectIds }),
    readMeta("daily_ran_at"),
    redoJobs(),
    modeSnapshot(),
  ]);
  const visible = working && inScope(scope, working.projectId) ? working : null;
  return {
    pending,
    working: visible?.units ?? 0,
    activity: visible?.kind ?? null,
    backlog,
    dailyRanAt,
    redo: jobs.filter((job) => inScope(scope, job.projectId)).map(({ projectId, day }) => ({ projectId, day })),
    lastError: lastError && inScope(scope, lastError.projectId) ? lastError.message : null,
    mode,
    modeRevision: revision,
    stopping: !!visible && !allowed(mode, visible.kind),
  };
}

/**
 * 「先把没整理的处理掉」：这几个项目（scope = null 是全部）此刻之前收尾的回合不再等空闲。也顺手解除退避（用户在等）。
 * 暂停时不认：那是打开页面时自动发的，不是用户要整理。
 */
export async function requestRetroFlush(scope: RetroScope): Promise<void> {
  if (await currentMode() === "paused") return;
  const at = new Date(clock()).toISOString();
  for (const key of scope === null ? ["*"] : scope) flushes.set(key, at);
  backoffUntil = 0;
  kickRetro();
}

/** 排一次「重新整理某项目某一天」。同一天已经排着就不重复排。 */
export async function requestRetroRedo(projectId: string, day: string): Promise<void> {
  await queueRedo(projectId, day);
  redoWaitUntil.delete(jobId({ projectId, day }));
  backoffUntil = 0;
  publishStatus();
  kickRetro();
}

/** 设置里换了档：让页面重读状态；从暂停切回来要马上接着做，不等下一个 30 秒。 */
export function retroModeChanged(): void {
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
