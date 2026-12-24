// 闸口上已经收下、还没写进讨论记录的那句意见（`tasks.duet_pending_note`）。
//
// 门只在内存里（gates.ts），讨论记录是文件，跟库都不在一笔事务里。只凭「门开了」就答「收下了」的话，进程在两者
// 之间没了，或记录那一下没写成，人说的话和随它交出去的附件就只剩一半。所以：
//   收下 = 这句话连同附件的归属写进库（acceptGateNote，一笔事务），然后才放门、才答请求；
//   了结 = 讨论者确认收下了它（launch.ts 的回执）：写进讨论记录、清掉，写不成的由 heard-lines.ts 补，不再当它欠着。
//          起跑前被停下、被拒收、说不上来，都还欠着。
// 没了结的由谁接着办：确证没送到的自己接着送 —— 失败之后按退避（retryOwedNote），漏掉的由调度每趟、开机各扫一遍
// （resumePendingNotes）；这场讨论下一次走到收尾时也会补上（重试、重跑，index.ts finishDiscussion）。
// 欠着的是「这句话没谈」，不是「准你自己跑起来」：开机接着谈是没人点的起跑，收下之后被停下、被按住的（noteResumeHold）
// 意见原样留着，放开了才接着谈；人重试、重跑或再说一句时一起谈。
// 说不清讨论者收没收到的（那一轮断了却没有回执，或者进程死在「拿去问了、回执还没记下」当中，asked）：不自己再问一遍，
// 告诉用户，由他重试或再说一句。那一轮失败、没答，都不等于没收到（asking.ts）。
import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { GateAction } from "@navi/shared";
import { db, dbClient } from "../db/index.js";
import { tasks } from "../db/schema.js";
import { handoffBlockReason } from "../handoff-guard.js";
import { freezeFacts, turnFreezeReason } from "../turn-freeze.js";
import { isTurnClaimed } from "../turn-lock.js";
import { handUploads, type HandableUploads } from "../uploads.js";
import { id, now } from "../util.js";
import { heard, resumeHeardLines } from "./heard-lines.js";
import { appendUnsureTurn } from "./timeline.js";

export type GateNoteAction = Extract<GateAction, { kind: "inject" | "ask" }>;
export interface PendingNote {
  id: string; action: GateNoteAction; actingUserId: string | null;
  /** `now` = 正拿它去问讨论者，回执还没落定；`unsure` = 问过了、说不上来收没收到，已经告诉用户、等他定。 */
  asked?: "now" | "unsure";
  /** 是哪一次问的（newAttempt）：上一个进程死在当中的才由恢复去告诉用户；迟到的结论只改得动自己那一次的记号。 */
  askedBy?: string;
}

function owedNote(taskId: string, raw: string | null | undefined): PendingNote | null {
  const note = raw ? JSON.parse(raw) as PendingNote : null;
  return note && !heard(taskId, note.id) ? note : null;
}

/** 上一句收下了还没谈（那一轮没送到讨论者手里就断了）：两句并成一句一起谈，哪句都不丢。 */
function joined(owed: GateNoteAction, next: GateNoteAction): GateNoteAction {
  const attachments = [...new Set([...(owed.attachments ?? []), ...(next.attachments ?? [])])];
  const said = { text: `${owed.text}\n\n${next.text}`.trim(), ...(attachments.length ? { attachments } : {}) };
  if (owed.kind === "ask" && next.kind === "ask") return { kind: "ask", ...said, ...(owed.target === next.target && next.target ? { target: next.target } : {}) };
  return { kind: "inject", ...said };
}

/**
 * 收下这句意见，返回接下来要谈的那一句。`handed` = 附件里核过、可以交给这条任务的那几份（uploads.ts），
 * 跟这句话同一笔落库。
 */
export async function acceptGateNote(taskId: string, said: GateNoteAction, actingUserId: string | null, handed: HandableUploads): Promise<GateNoteAction> {
  return db.transaction(async (transaction) => {
    const row = (await transaction.select({ note: tasks.duetPendingNote }).from(tasks).where(eq(tasks.id, taskId))).at(0);
    const owed = owedNote(taskId, row?.note);
    const action = owed ? joined(owed.action, said) : said;
    await transaction.update(tasks).set({ duetPendingNote: JSON.stringify({ id: id(), action, actingUserId } satisfies PendingNote) })
      .where(eq(tasks.id, taskId));
    await handUploads(handed, taskId, transaction);
    return action;
  }, { behavior: "immediate" });
}

const storedNote = async (taskId: string) =>
  (await db.select({ note: tasks.duetPendingNote }).from(tasks).where(eq(tasks.id, taskId))).at(0)?.note;

export async function pendingGateNote(taskId: string): Promise<PendingNote | null> {
  return owedNote(taskId, await storedNote(taskId));
}

// 下面两笔都从「先读到的那一句」出发，写的时候那一列可能已经换成后来收下的另一句：一律按 noteId 认，对不上就什么都不动。
const isNote = (taskId: string, noteId: string) => and(eq(tasks.id, taskId), sql`json_extract(${tasks.duetPendingNote}, '$.id') = ${noteId}`);

/** 这句话不用再谈了：谈过了，或者用户不等它、直接收了这场讨论。 */
export async function settleGateNote(taskId: string, noteId: string): Promise<void> {
  await db.update(tasks).set({ duetPendingNote: null }).where(isNote(taskId, noteId));
}

const PROCESS = id();
let attempts = 0;
/** 「拿它去问」这一次的编号，认得出是哪个进程的哪一次（asking.ts）。 */
export const newAttempt = (): string => `${PROCESS}:${++attempts}`;

const markAs = (asked: NonNullable<PendingNote["asked"]>, attempt?: string) =>
  ({ duetPendingNote: sql`json_set(${tasks.duetPendingNote}, '$.asked', ${asked}${attempt ? sql`, '$.askedBy', ${attempt}` : sql``})` });

/** 马上要拿它去问了：进程死在回执落下之前时，重启后认得出「说不清问没问到」。 */
export async function markAsking(taskId: string, noteId: string, attempt: string): Promise<void> {
  await db.update(tasks).set(markAs("now", attempt)).where(isNote(taskId, noteId));
}

/**
 * `attempt` 那一次有了结局、没有确认收下：`unsure` = 说不上来，留给用户定；否则就是没问过，接着送。
 * 从不抛，写不成一直补：记号停在「正在问」的话，这句话在这个进程里再没人管。
 */
export async function closeAsking(taskId: string, noteId: string, attempt: string, unsure: boolean, tries = 0): Promise<void> {
  if (dbClient.closed) return;
  try {
    await db.update(tasks).set(unsure ? markAs("unsure") : { duetPendingNote: sql`json_remove(${tasks.duetPendingNote}, '$.asked', '$.askedBy')` })
      .where(and(isNote(taskId, noteId), sql`json_extract(${tasks.duetPendingNote}, '$.askedBy') = ${attempt}`));
    if (!unsure) await retryOwedNote(taskId);
  } catch (error) {
    console.warn(`[navi] 讨论 ${taskId} 没确认送到的那句没记回去，接着补:`, error);
    setTimeout(() => void closeAsking(taskId, noteId, attempt, unsure, tries + 1), Math.min(200 * 2 ** Math.min(tries, 8), 30_000)).unref();
  }
}

/**
 * 这场讨论此刻不许自己接着谈的原因；null = 可以。占着回合锁问，按持久事实当场读：占到锁时一次，
 * CLI 起跑前最后一次（turn.ts）。
 * 停在闸口、或已经收口的才接着谈：停下的（canceled）是人说了别跑，排着的（backlog）等轮到它，验收过的不再动。按没按住跟队列、
 * 定时同一份判据（task-hold.ts）；接力出去的在那一头谈。`turnFreezeReason` 会消费撤回标记，排在最后；
 * `peek` = 没占着锁、只是看一眼，不碰别人的标记。
 */
export async function noteResumeHold(taskId: string, peek = false): Promise<string | null> {
  const task = (await db.select({ status: tasks.status, stage: tasks.stage, handoff: tasks.handoff }).from(tasks).where(eq(tasks.id, taskId))).at(0);
  if (!task) return "任务已删除";
  if (!["awaiting_review", "done", "failed"].includes(task.status)) return `讨论停在 ${task.status}`;
  if (task.stage === "accepted" || task.stage === "merged") return "讨论已经验收";
  return handoffBlockReason(task.handoff) ?? (await (peek ? freezeFacts : turnFreezeReason)(taskId, true))?.reason ?? null;
}

const UNSURE_NOTE = "服务在这句话送给讨论者的当中断开了，说不清讨论者收没收到，没有自动再问一遍。它还留着：重试，或者再说一句，都会一起送过去。";

// 每重送一次都真起一个 CLI、任务亮一次「在跑」，所以越隔越久。只记在内存里：重启过就当场再试。
const RETRY_MS = [200, 1_000, 3_000, 30_000, 120_000, 600_000, 1_800_000];
const retries = new Map<string, { noteId: string; tries: number; at: number; timer: NodeJS.Timeout }>();

function forgetRetry(taskId: string): void {
  clearTimeout(retries.get(taskId)?.timer);
  retries.delete(taskId);
}

/** 欠着的那句确证没送到：按退避排下一次。已经排上的、说不清收没收到的、不欠了的都不排。 */
export async function retryOwedNote(taskId: string): Promise<void> {
  if (dbClient.closed) return;
  const note = await pendingGateNote(taskId);
  if (!note || note.asked) return forgetRetry(taskId);
  const last = retries.get(taskId);
  const same = last?.noteId === note.id;
  if (same && last.at > Date.now()) return;
  const tries = same ? last.tries + 1 : 0;
  const wait = RETRY_MS[Math.min(tries, RETRY_MS.length - 1)]!;
  forgetRetry(taskId);
  const timer = setTimeout(() => void resumeNote(taskId, false), wait);
  timer.unref();
  retries.set(taskId, { noteId: note.id, tries, at: Date.now() + wait, timer });
  console.warn(`[navi] 讨论 ${taskId} 收下的意见没送到讨论者，${wait}ms 后再送（第 ${tries + 1} 次）`);
}

/** 接着谈这一场欠着的那句。`boot` = 开机头一趟，不看退避。从不抛。 */
async function resumeNote(taskId: string, boot: boolean): Promise<void> {
  if (dbClient.closed) return;
  try {
    const stored = await storedNote(taskId);
    const note = owedNote(taskId, stored);
    if (!note) {
      forgetRetry(taskId);
      if (stored) await settleGateNote(taskId, (JSON.parse(stored) as PendingNote).id);
      return;
    }
    if (note.asked) {
      if (note.asked === "unsure" || note.askedBy?.startsWith(`${PROCESS}:`)) return; // 已经说过了；这个进程正在问
      appendUnsureTurn(taskId, note.action.kind === "ask" && note.action.target === "B" ? "B" : "A", UNSURE_NOTE, now());
      await db.update(tasks).set(markAs("unsure")).where(isNote(taskId, note.id));
      return;
    }
    const last = retries.get(taskId);
    if (!boot && last?.noteId === note.id && last.at > Date.now()) return;
    // 停着的、正忙的先放着，下一趟再看。准不准跑占到锁之后还要再认一次，这里先看一眼只为不白占一下锁。
    if (isTurnClaimed(taskId) || await noteResumeHold(taskId, true)) return;
    const { resumeAtGate } = await import("./index.js");
    // 不等它谈完：一场要谈到收尾才回来，扫一遍的不能一场等一场。
    void resumeAtGate(taskId, note.action, { automatic: true })
      .catch((error) => console.error(`[navi] 讨论 ${taskId} 收下的意见没能接着谈:`, error));
  } catch (error) {
    console.error(`[navi] 讨论 ${taskId} 欠着的意见这一趟没处理成:`, error);
  }
}

/**
 * 收下了、讨论者还没收到的，接着谈下去；停着的、说不清收没收到的留着（见文件头）。开机一趟、之后调度每趟都来（schedules.ts）：
 * 失败之后的重送有自己的计时，这里接住的是没人排的 —— 开机那一下没读成、当时正忙、停着的后来放开了。
 */
export async function resumePendingNotes(boot = true): Promise<void> {
  await resumeHeardLines().catch((error) => console.error("[navi] 讨论者收下的话没能接着补进记录:", error));
  const owed = await db.select({ id: tasks.id }).from(tasks).where(and(isNotNull(tasks.duetPendingNote), eq(tasks.archived, false)));
  for (const { id: taskId } of owed) await resumeNote(taskId, boot);
}
