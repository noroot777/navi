// Bot 对话上下文的持久状态：切口（压缩 / 清空）、每条会话行的「种子」，以及只活在内存里的压缩进度与失败记录。
// 读写口径见 bot/context-compact.ts（切口怎么来）和 bot/context-turn.ts（每一轮怎么用）。
import { createHash } from "node:crypto";
import { and, desc, eq, gt, inArray } from "drizzle-orm";
import type { BotContextTrigger } from "@navi/shared/bot";
import { db } from "../db/index.js";
import { botContextCuts, botContextSeeds, sessions, sessionTurns } from "../db/schema.js";
import { now } from "../util.js";
import type { ConversationEntry } from "./context-record.js";

export type CutRow = typeof botContextCuts.$inferSelect;
export type SeedRow = typeof botContextSeeds.$inferSelect;

/** 最新那一刀：之后的原话就是「最近原话」，它带的摘要（清空没有）就是模型看到的摘要。 */
export async function latestCut(botId: string): Promise<CutRow | null> {
  return (await db.select().from(botContextCuts).where(eq(botContextCuts.botId, botId))
    .orderBy(desc(botContextCuts.createdAt), desc(botContextCuts.id)).limit(1)).at(0) ?? null;
}

/** 这一刀之后还在模型眼下的记录。 */
export function afterCut(entries: readonly ConversationEntry[], cut: Pick<CutRow, "throughAt"> | null): ConversationEntry[] {
  return cut ? entries.filter((entry) => entry.at > cut.throughAt) : [...entries];
}

/**
 * 落一刀，并让这个 Bot 的每一条会话行下一轮都换一条新的 CLI 会话、按新的上下文重建（`contextRebuildAt`，
 * 同删消息那条路：turn-session-pick.ts 的 reseed）。两件事同一笔事务：要么都有，要么都没有。
 */
export async function insertCut(cut: typeof botContextCuts.$inferInsert, taskId: string): Promise<void> {
  await db.transaction(async (transaction) => {
    await transaction.insert(botContextCuts).values(cut);
    await transaction.update(sessions).set({ contextRebuildAt: now() }).where(eq(sessions.taskId, taskId));
  }, { behavior: "immediate" });
}

/** 让这一条会话行下一轮重建（瘦身）。 */
export async function markRebuild(sessionId: string): Promise<void> {
  await db.update(sessions).set({ contextRebuildAt: now() }).where(eq(sessions.id, sessionId));
}

export async function deleteBotContext(botId: string): Promise<void> {
  await db.delete(botContextCuts).where(eq(botContextCuts.botId, botId));
  await db.delete(botContextSeeds).where(eq(botContextSeeds.botId, botId));
  failures.delete(botId);
}

// ── 种子：这条会话行的 CLI 上下文里放着哪一版「人设 + 记忆」──

export const standingHash = (standing: string): string => createHash("sha256").update(standing).digest("hex").slice(0, 32);

export async function seedOf(sessionId: string): Promise<SeedRow | null> {
  return (await db.select().from(botContextSeeds).where(eq(botContextSeeds.sessionId, sessionId))).at(0) ?? null;
}

/**
 * 这一轮的输入确认送达之后记下：现在是哪一版设定、对话交到了此刻（回合锁占着，别的会话行这期间说不了话）。
 * `fresh` = 这一轮起了一条新 CLI 会话，种下的时刻跟着更新；续上的只更新指纹和进度。
 */
export async function recordSeed(botId: string, sessionId: string, hash: string, fresh: boolean): Promise<void> {
  const at = now();
  await db.insert(botContextSeeds).values({ sessionId, botId, standingHash: hash, seededAt: at, coveredAt: at })
    .onConflictDoUpdate({
      target: botContextSeeds.sessionId,
      set: fresh ? { standingHash: hash, seededAt: at, coveredAt: at } : { standingHash: hash, coveredAt: at },
    });
}

/** 这条会话行从种下以来收口了几轮。 */
export async function turnsSince(sessionId: string, since: string): Promise<number> {
  const rows = await db.select({ id: sessionTurns.id }).from(sessionTurns)
    .where(and(eq(sessionTurns.sessionId, sessionId), gt(sessionTurns.startedAt, since)));
  return rows.length;
}

export async function botSessionRows(taskId: string, ids?: string[]) {
  const rows = await db.select().from(sessions).where(ids ? and(eq(sessions.taskId, taskId), inArray(sessions.id, ids)) : eq(sessions.taskId, taskId));
  return rows.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

// ── 只活在内存里的：正在压缩、最近一次失败、哪一次水位已经试过 ──
// 重启就没了，没关系：正在压缩的那一刀没落库（失败不改历史），重启后第一轮按水位再判一次。

type Job = { abort: AbortController; done: Promise<unknown> };
const compacting = new Map<string, Job>();
const failures = new Map<string, { at: string; trigger: BotContextTrigger; error: string }>();
const attempted = new Map<string, string>();

export function compactingOf(botId: string): Job | null {
  return compacting.get(botId) ?? null;
}

/** 登记一次压缩：`run` 拿到中止信号开始干，干完（成败都算）自己撤下登记。 */
export function trackCompacting<T>(botId: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const abort = new AbortController();
  const job: Job = { abort, done: Promise.resolve() };
  compacting.set(botId, job);
  const done = Promise.resolve().then(() => run(abort.signal)).finally(() => {
    if (compacting.get(botId) === job) compacting.delete(botId);
  });
  job.done = done.catch(() => {});
  return done;
}

export function failureOf(botId: string) {
  return failures.get(botId) ?? null;
}

export function noteFailure(botId: string, trigger: BotContextTrigger, error: string): void {
  failures.set(botId, { at: now(), trigger, error });
}

export function clearFailure(botId: string): void {
  failures.delete(botId);
}

/**
 * 自动压缩按「哪一次水位」只试一次（会话行 + 那一轮收口的时刻）：失败了不在同一个水位上反复重试，
 * 下一轮收口报了新水位再判。
 */
export function firstAttempt(botId: string, mark: string): boolean {
  if (attempted.get(botId) === mark) return false;
  attempted.set(botId, mark);
  return true;
}
