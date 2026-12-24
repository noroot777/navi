// 闸口上已经收下、还没写进讨论记录的那句意见（`tasks.duet_pending_note`）。
//
// 门只在内存里（gates.ts），讨论记录是文件，跟库都不在一笔事务里。只凭「门开了」就答「收下了」的话，进程在两者
// 之间没了，或记录那一下没写成，人说的话和随它交出去的附件就只剩一半。所以：
//   收下 = 这句话连同附件的归属写进库（acceptGateNote，一笔事务），然后才放门、才答请求；
//   了结 = 讨论者确认收下了它（launch.ts 的回执）：写进讨论记录、清掉，写不成的由 heard-lines.ts 补，不再当它欠着。
//          起跑前被停下、被拒收、说不上来，都还欠着。
// 它此刻处在哪一步、下一次什么时候送，全在这一列里，每一步都是一笔认 id 的条件写；内存里不另记一份，哪条失败路径也不用
// 自己去安排下一次（bookResend）。没了结的由谁接着办：确证没送到的，调度每趟、开机照这一列自己接着送（resumePendingNotes）；
// 这场讨论下一次走到收尾时也会补上（重试、重跑，index.ts finishDiscussion）。
// 欠着的是「这句话没谈」，不是「准你自己跑起来」：开机接着谈是没人点的起跑，收下之后被停下、被按住的（noteResumeHold）
// 意见原样留着，放开了才接着谈；人重试、重跑或再说一句时一起谈。
// 说不清讨论者收没收到的（那一轮断了却没有回执，或者进程死在「拿去问了、回执还没记下」当中，asked）：不自己再问一遍，
// 告诉用户，由他重试或再说一句。那一轮失败、没答，都不等于没收到（asking.ts）。
import { and, eq, isNotNull, sql, type SQL } from "drizzle-orm";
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
  /** 自己接着送的账：送过几次、下一次最早什么时候（毫秒）。没有 = 还没自己送过，随时可以。 */
  resend?: { tries: number; at: number };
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

// 每重送一次都真起一个 CLI、任务亮一次「在跑」，所以越隔越久。
const RESEND_MS = [200, 1_000, 3_000, 30_000, 120_000, 600_000, 1_800_000];
const resendWait = (tries: number): number => RESEND_MS[Math.min(tries, RESEND_MS.length - 1)]!;
const resendOf = (tries: number) => sql`'$.resend', json(${JSON.stringify({ tries, at: Date.now() + resendWait(tries) })})`;
const notePatch = (patch: SQL) => ({ duetPendingNote: patch });

/** 马上要拿它去问了：进程死在回执落下之前时，重启后认得出「说不清问没问到」。人点的那一次重新从头数重送。 */
export async function markAsking(taskId: string, noteId: string, attempt: string, automatic: boolean): Promise<void> {
  const base = automatic ? sql`${tasks.duetPendingNote}` : sql`json_remove(${tasks.duetPendingNote}, '$.resend')`;
  await db.update(tasks).set(notePatch(sql`json_set(${base}, '$.asked', 'now', '$.askedBy', ${attempt})`)).where(isNote(taskId, noteId));
}

/**
 * 自己要送这一次了：**动手之前**先把再下一次排好。这一次不管断在哪一步（没备好、起不来、进程没了、哪个出口忘了说），
 * 下一次都已经在库里，不靠每条失败路径各自记得去排。
 */
export async function bookResend(taskId: string, note: PendingNote): Promise<void> {
  await db.update(tasks).set(notePatch(sql`json_set(${tasks.duetPendingNote}, ${resendOf((note.resend?.tries ?? 0) + 1)})`)).where(isNote(taskId, note.id));
}

/** 起跑前被停下、按住：没送就不算送过一次，退回排它之前的样子。 */
export async function unbookResend(taskId: string, note: PendingNote): Promise<void> {
  await db.update(tasks).set(notePatch(note.resend
    ? sql`json_set(${tasks.duetPendingNote}, '$.resend', json(${JSON.stringify(note.resend)}))`
    : sql`json_remove(${tasks.duetPendingNote}, '$.resend')`)).where(isNote(taskId, note.id));
}

/**
 * `attempt` 那一次有了结局、没有确认收下：`unsure` = 说不上来，留给用户定；否则就是没问过，从此刻起隔一段再送。
 * 从不抛，写不成一直补：记号停在「正在问」的话，这句话在这个进程里再没人管。
 */
export async function closeAsking(taskId: string, note: PendingNote, attempt: string, unsure: boolean, tries = 0): Promise<void> {
  if (dbClient.closed) return;
  const sent = note.resend?.tries ?? 0;
  try {
    const closed = await db.update(tasks).set(notePatch(unsure
      ? sql`json_remove(json_set(${tasks.duetPendingNote}, '$.asked', 'unsure'), '$.resend')`
      : sql`json_set(json_remove(${tasks.duetPendingNote}, '$.asked', '$.askedBy'), ${resendOf(sent)})`))
      .where(and(isNote(taskId, note.id), sql`json_extract(${tasks.duetPendingNote}, '$.askedBy') = ${attempt}`))
      .returning({ id: tasks.id });
    if (closed.length && !unsure) wakeResend(taskId, resendWait(sent));
  } catch (error) {
    console.warn(`[navi] 讨论 ${taskId} 没确认送到的那句没记回去，接着补:`, error);
    setTimeout(() => void closeAsking(taskId, note, attempt, unsure, tries + 1), Math.min(200 * 2 ** Math.min(tries, 8), 30_000)).unref();
  }
}

/** 短的那几档等不到调度那一趟，到点自己来看一眼。只是叫醒：该不该送照库里写的来，丢了、叫重了都不碍事。 */
function wakeResend(taskId: string, wait: number): void {
  if (wait < 30_000) setTimeout(() => void resumeNote(taskId, false), wait + 5).unref();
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

/** 接着谈这一场欠着的那句。`boot` = 开机头一趟，不等下一次的点。从不抛。 */
async function resumeNote(taskId: string, boot: boolean): Promise<void> {
  if (dbClient.closed) return;
  try {
    const stored = await storedNote(taskId);
    const note = owedNote(taskId, stored);
    if (!note) {
      if (stored) await settleGateNote(taskId, (JSON.parse(stored) as PendingNote).id);
      return;
    }
    if (note.asked) {
      if (note.asked === "unsure" || note.askedBy?.startsWith(`${PROCESS}:`)) return; // 已经说过了；这个进程正在问
      appendUnsureTurn(taskId, note.action.kind === "ask" && note.action.target === "B" ? "B" : "A", UNSURE_NOTE, now());
      await db.update(tasks).set(notePatch(sql`json_set(${tasks.duetPendingNote}, '$.asked', 'unsure')`)).where(isNote(taskId, note.id));
      return;
    }
    if (!boot && note.resend && note.resend.at > Date.now()) return;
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
 * 收下了、讨论者还没收到的，接着谈下去；停着的、说不清收没收到的留着（见文件头）。开机一趟、之后调度每趟都来（schedules.ts）。
 */
export async function resumePendingNotes(boot = true): Promise<void> {
  await resumeHeardLines().catch((error) => console.error("[navi] 讨论者收下的话没能接着补进记录:", error));
  const owed = await db.select({ id: tasks.id }).from(tasks).where(and(isNotNull(tasks.duetPendingNote), eq(tasks.archived, false)));
  for (const { id: taskId } of owed) await resumeNote(taskId, boot);
}
