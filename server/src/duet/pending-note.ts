// 闸口上已经收下、还没写进讨论记录的那句意见（`tasks.duet_pending_note`）。
//
// 门只在内存里（gates.ts），讨论记录是文件，跟库都不在一笔事务里。只凭「门开了」就答「收下了」的话，进程在两者
// 之间没了，或记录那一下没写成，人说的话和随它交出去的附件就只剩一半。所以：
//   收下 = 这句话连同附件的归属写进库（acceptGateNote，一笔事务），然后才放门、才答请求；
//   了结 = 讨论者确认收下了它（launch.ts 的回执）：写进讨论记录、清掉，写不成的由 heard-lines.ts 补，不再当它欠着。
//
// 没送到的接着送，是**那一轮自己**的事（launch.ts）。一轮收了还没了结，就停在「等用户定」（endAsking）：重试、重跑、再说一句
// 时一起谈（index.ts finishDiscussion），此外没有谁会再把一场收了的讨论叫起来。所以停止、暂停、归档不必再为它另设一道边界。
// 只有一种例外：收下之后一轮都还没收过、进程就没了 —— 那是被打断的一轮，开机接着谈（resumePendingNotes）。收下之后被停下、
// 被按住的不接（noteResumeHold），意见原样留着。进程死在「拿去问了、回执还没记下」当中的，说不清收没收到：告诉用户，由他定。
import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { GateAction, TaskStatus } from "@navi/shared";
import { db, dbClient } from "../db/index.js";
import { tasks } from "../db/schema.js";
import { handoffBlockReason } from "../handoff-guard.js";
import { freezeFacts, turnFreezeReason } from "../turn-freeze.js";
import { handUploads, type HandableUploads } from "../uploads.js";
import { id, now } from "../util.js";
import { heard, resumeHeardLines } from "./heard-lines.js";
import { appendUnsureTurn } from "./timeline.js";
import { readRows } from "./transcript-file.js";

export type GateNoteAction = Extract<GateAction, { kind: "inject" | "ask" }>;
export interface PendingNote {
  id: string; action: GateNoteAction; actingUserId: string | null;
  /**
   * 没有 = 收下之后还没有哪一轮收过；`now` = 正拿它去问讨论者，回执还没落定；`ended` = 问它的那一轮已经收了、没确认收下，等用户定。
   * 只往后走：`ended` 之后不会再变回「没问过」。
   */
  asked?: "now" | "ended";
  /** 盖 `now` 的是哪个进程：开机要告诉用户的是**上一个**进程死在当中的，不是这个进程正在问的。 */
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

/** 马上要拿它去问了。 */
export async function markAsking(taskId: string, note: PendingNote): Promise<void> {
  await db.update(tasks).set({ duetPendingNote: sql`json_set(${tasks.duetPendingNote}, '$.asked', 'now', '$.askedBy', ${PROCESS})` }).where(isNote(taskId, note.id));
}

/**
 * 这一次明确没问到，退回问之前那一笔：`note` 是问之前读到的。之前那一次本来就说不清的，照样说不清。
 * 写不成就停在 `now`：没有谁会自己去问它，开机也只当成说不清。
 */
export async function unmarkAsking(taskId: string, note: PendingNote): Promise<void> {
  const back = note.asked ? sql`json_set(${tasks.duetPendingNote}, '$.asked', 'ended')` : sql`json_remove(${tasks.duetPendingNote}, '$.asked', '$.askedBy')`;
  await db.update(tasks).set({ duetPendingNote: back }).where(isNote(taskId, note.id))
    .catch((error) => console.warn(`[navi] 讨论 ${taskId} 没送到的那句没记回去:`, error));
}

/** 一轮收了：还欠着的那句从此等用户定。占着回合锁调：收下新话也要先占到这把锁，盖不着它。 */
export async function endAsking(taskId: string): Promise<void> {
  await db.update(tasks).set({ duetPendingNote: sql`json_set(${tasks.duetPendingNote}, '$.asked', 'ended')` })
    .where(and(eq(tasks.id, taskId), isNotNull(tasks.duetPendingNote)))
    .catch((error) => console.warn(`[navi] 讨论 ${taskId} 没谈成的那句没记下来:`, error));
}

/** 停在这几样上的才接着谈。 */
export const RESUMABLE: TaskStatus[] = ["awaiting_review", "done", "failed"];

// 开机恢复已经占住回合、还没落成「在跑」的那几场。这一段里欠账标成了「正在问」，状态和进程都还没有，从哪一样都推不出它
// 活着，所以由接手的那一轮自己登记（index.ts resumeAtGate）：占到锁登记，落成「在跑」或者收了就划掉。
const takingOver = new Set<string>();
export const beginTakeover = (taskId: string): void => { takingOver.add(taskId); };
export const endTakeover = (taskId: string): void => { takingOver.delete(taskId); };

/** 没人点，它也会自己接着谈：正在接手的，或者收下之后还没有哪一轮收过、也没人按着它的。停止键认它（task-actions.ts）。 */
export async function resumesByItself(task: typeof tasks.$inferSelect): Promise<boolean> {
  if (task.archived || !RESUMABLE.includes(task.status as TaskStatus)) return false;
  if (takingOver.has(task.id)) return true;
  if (!task.duetPendingNote) return false;
  const note = JSON.parse(task.duetPendingNote) as PendingNote;
  if (note.asked) return false;
  try { if (heard(task.id, note.id)) return false; } catch { /* 记录读不了：恢复者还在等它读得成 */ }
  return !await noteResumeHold(task.id, true);
}

/**
 * 这场讨论此刻不许自己接着谈的原因；null = 可以。占着回合锁问，按持久事实当场读：占到锁时一次，
 * CLI 起跑前最后一次（turn.ts）。
 * 停在闸口、或已经收口的才接着谈：停下的（canceled）是人说了别跑，排着的（backlog）等轮到它，验收过的不再动。按没按住跟队列、
 * 定时同一份判据（task-hold.ts）；接力出去的在那一头谈。`turnFreezeReason` 会消费撤回标记，排在最后；
 * `peek` = 没占着锁、只看持久事实，不碰别人的标记。
 */
export async function noteResumeHold(taskId: string, peek = false): Promise<string | null> {
  const task = (await db.select({ status: tasks.status, stage: tasks.stage, handoff: tasks.handoff }).from(tasks).where(eq(tasks.id, taskId))).at(0);
  if (!task) return "任务已删除";
  if (!RESUMABLE.includes(task.status as TaskStatus)) return `讨论停在 ${task.status}`;
  if (task.stage === "accepted" || task.stage === "merged") return "讨论已经验收";
  return handoffBlockReason(task.handoff) ?? (await (peek ? freezeFacts : turnFreezeReason)(taskId, true))?.reason ?? null;
}

const UNSURE_NOTE = "服务在这句话送给讨论者的当中断开了，说不清讨论者收没收到，没有自动再问一遍。它还留着：重试，或者再说一句，都会一起送过去。";

// 接手之前的那几步（占锁、读库、读记录）都可能一时不成。发出去不等于有人接手，所以每一场都有一个恢复者一直看着它，
// 直到有了着落：一个回合真的接手了（之后收成什么样是那一轮的事）；或者用户停下、按住了它；或者它已经在等用户定。
const LOOK_AGAIN_MS = [1_000, 5_000, 30_000];
const lookAgain = (tries: number, look: (tries: number) => void): void => {
  if (!dbClient.closed) setTimeout(() => look(tries + 1), LOOK_AGAIN_MS[Math.min(tries, LOOK_AGAIN_MS.length - 1)]!).unref();
};

/** 从不抛。只等到「要不要接着谈」有了结论，不等谈完：一场要谈到收尾才回来，不能一场等一场。 */
async function recoverNote(taskId: string, tries = 0): Promise<void> {
  if (dbClient.closed) return;
  const again = (error?: unknown) => {
    if (error && !dbClient.closed) console.error(`[navi] 讨论 ${taskId} 收下的意见这一下没能接着谈，隔一会儿再看:`, error);
    lookAgain(tries, (next) => void recoverNote(taskId, next));
  };
  let action: GateNoteAction | null;
  try { action = await noteToResume(taskId); } catch (error) { return again(error); }
  if (!action) return;
  const { resumeAtGate } = await import("./index.js");
  // 谈哪一句、准不准跑，占到锁之后按当时的事实定。没接手又没人按着它（锁正忙、正在验收）= 晚点再看；别的回合收了会把它记成等用户定。
  void resumeAtGate(taskId, action, { automatic: true })
    .then(async (taken) => { if (!taken && !await noteResumeHold(taskId, true)) again(); })
    .catch(again);
}

/** 这一场此刻要不要由开机恢复接着谈；null = 有着落了。 */
async function noteToResume(taskId: string): Promise<GateNoteAction | null> {
  const stored = await storedNote(taskId);
  const note = owedNote(taskId, stored);
  if (!note) {
    if (stored) await settleGateNote(taskId, (JSON.parse(stored) as PendingNote).id);
    return null;
  }
  if (!note.asked) return note.action;
  if (note.asked === "ended" || note.askedBy === PROCESS) return null; // 等用户定；这个进程正在问
  // 先说再记：记那一笔没成会重来，说过的不说第二遍。
  if (readRows(taskId).at(-1)?.error !== UNSURE_NOTE) {
    appendUnsureTurn(taskId, note.action.kind === "ask" && note.action.target === "B" ? "B" : "A", UNSURE_NOTE, now());
  }
  await db.update(tasks).set({ duetPendingNote: sql`json_set(${tasks.duetPendingNote}, '$.asked', 'ended')` }).where(isNote(taskId, note.id));
  return null;
}

/** 只在开机走这一趟：收下了、还没有哪一轮收过的，接着谈下去；停着的、等用户定的留着（见文件头）。从不抛。 */
export async function resumePendingNotes(tries = 0): Promise<void> {
  if (dbClient.closed) return;
  let owed: { id: string }[];
  try {
    await resumeHeardLines();
    owed = await db.select({ id: tasks.id }).from(tasks).where(and(isNotNull(tasks.duetPendingNote), eq(tasks.archived, false)));
  } catch (error) {
    console.error("[navi] 讨论里收下的意见没能清点，隔一会儿再来:", error);
    return lookAgain(tries, (next) => void resumePendingNotes(next));
  }
  await Promise.all(owed.map(({ id: taskId }) => recoverNote(taskId)));
}
