// 闸口上已经收下、还没写进讨论记录的那句意见（`tasks.duet_pending_note`）。
//
// 门只在内存里（gates.ts），讨论记录是文件，跟库都不在一笔事务里。只凭「门开了」就答「收下了」的话，进程在两者
// 之间没了，或记录那一下没写成，人说的话和随它交出去的附件就只剩一半。所以：
//   收下 = 这句话连同附件的归属写进库（acceptGateNote，一笔事务），然后才放门、才答请求；
//   了结 = 讨论者确认收下了它（launch.ts 的回执）：写进讨论记录、清掉，写不成的由 heard-lines.ts 补，不再当它欠着。
//
// 明确没送到的接着送，是**那一轮自己**的事（launch.ts）。一轮收了还没了结，就停在「等用户定」（endAsking）：重试、继续、重跑、
// 再说一句时一起谈（index.ts finishDiscussion），此外没有谁会再把一场收了的讨论叫起来。
// 收下之后还没有哪一轮收过的（进程没了、开工前被按住又放开），由系统接着办：开机、按住它的那边放开、它所在的队列空出来、
// 调度 tick，都来问同一句（sweepPendingNotes），从 startOwed 一处起跑：跟别的自动起跑一样要轮得到它（前面的没完、同队有人
// 在跑、同组名额满了都不起），轮不到就留在库里等下一次来问。欠着的是「这句话没谈」，不是「准你自己跑起来」：收下之后被停下、
// 被按住的（noteResumeHold）意见原样留着。
// 进程死在「拿去问了、回执还没记下」当中的，说不清收没收到：告诉用户，由他定，不自动再问一遍。
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { GateAction, TaskStatus } from "@navi/shared";
import { db } from "../db/index.js";
import { tasks } from "../db/schema.js";
import { handoffBlockReason } from "../handoff-guard.js";
import { claimLaunchTurn } from "../launch-capacity.js";
import { seatThenStart } from "../queue-seat.js";
import { queueBlockers } from "../queues.js";
import { isTurnClaimed, releaseTurn } from "../runs.js";
import { setTaskStatus } from "../status.js";
import { freezeFacts, takeFreeze } from "../turn-freeze.js";
import { handUploads, type HandableUploads } from "../uploads.js";
import { id } from "../util.js";
import { heard, resumeHeardLines } from "./heard-lines.js";
import { appendUnheardTurn } from "./timeline.js";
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
  let first = false;
  const action = await db.transaction(async (transaction) => {
    const row = (await transaction.select({ note: tasks.duetPendingNote }).from(tasks).where(eq(tasks.id, taskId))).at(0);
    const owed = owedNote(taskId, row?.note);
    first = !owed;
    const action = owed ? joined(owed.action, said) : said;
    await transaction.update(tasks).set({ duetPendingNote: JSON.stringify({ id: id(), action, actingUserId } satisfies PendingNote) })
      .where(eq(tasks.id, taskId));
    await handUploads(handed, taskId, transaction);
    return action;
  }, { behavior: "immediate" });
  if (first) handledHere.add(taskId); // 说这句的人就在跟前，由他这一下起跑；并进上一个进程那句的，照那句算
  return action;
}

export async function pendingGateNote(taskId: string): Promise<PendingNote | null> {
  const row = (await db.select({ note: tasks.duetPendingNote }).from(tasks).where(eq(tasks.id, taskId))).at(0);
  return owedNote(taskId, row?.note);
}

// 下面几笔都从「先读到的那一句」出发，写的时候那一列可能已经换成后来收下的另一句：一律按 noteId 认，对不上就什么都不动。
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

/**
 * 这场讨论此刻不许自己接着谈的原因；null = 可以。占着回合锁问，按持久事实当场读：占到锁时一次，
 * CLI 起跑前最后一次（turn.ts）。撤回标记在最后同步消费。
 */
export async function noteResumeHold(taskId: string, seated = false): Promise<string | null> {
  const held = await heldBack(taskId, seated);
  return held ?? takeFreeze(taskId)?.reason ?? null;
}

/**
 * 停在闸口、或已经收口的才接着谈：停下的（canceled）是人说了别跑，排着的（backlog）等轮到它，验收过的不再动；`seated` = 为这次
 * 起跑占着队列的执行位，状态是 queued。按没按住跟队列、定时同一份判据（task-hold.ts）；接力出去的在那一头谈。
 */
async function heldBack(taskId: string, seated: boolean): Promise<string | null> {
  const task = (await db.select({ status: tasks.status, stage: tasks.stage, handoff: tasks.handoff }).from(tasks).where(eq(tasks.id, taskId))).at(0);
  if (!task) return "任务已删除";
  if (![...RESUMABLE, ...(seated ? ["queued"] : [])].includes(task.status)) return `讨论停在 ${task.status}`;
  if (task.stage === "accepted" || task.stage === "merged") return "讨论已经验收";
  return handoffBlockReason(task.handoff) ?? (await freezeFacts(taskId, true))?.reason ?? null;
}

/**
 * 哪些讨论的意见，这个进程已经有过交代：真的有一句起来了（turn.ts，不管谁起的）、没起来已经按失败了结（run-state.ts），
 * 或者就是在这个进程里收下的。收了口的（完成、失败）只替上一个进程接着谈，有过交代的等人重试，光看库里的状态分不出这两种。
 *
 * 记的是「交代过」，不是「还在等」：没记上的一律还欠着。开机那一次查库失败、记录读不了、正被占着、没轮到、被按住、开工前
 * 撤回，哪一步停下都不用登记，下一次来问自然还在。反过来记，就得保证每个中途退出的地方都先登记过，漏一处那句就再没人管。
 * 进程起来时是空的，之后只加不清：开机那一趟排在几步补偿后面，轮到它之前，人可能已经说过话、谈过一轮。
 */
const handledHere = new Set<string>();
export const noteStarted = (taskId: string): void => { handledHere.add(taskId); };

// 系统已经占住回合、还没落成「在跑」的那几场。这一段里欠账标成了「正在问」，状态和进程都还没有，从哪一样都推不出它活着，
// 所以由接手的那一轮自己登记（index.ts resumeAtGate）：占到锁登记，落成「在跑」或者收了就划掉。
const takingOver = new Set<string>();
export const beginTakeover = (taskId: string): void => { takingOver.add(taskId); };
export const endTakeover = (taskId: string): void => { takingOver.delete(taskId); };

/** 没人点，它也会自己接着谈：正在接手的，或者还等着轮到它、也没人按着的。停止键认它（task-actions.ts）。 */
export async function resumesByItself(task: typeof tasks.$inferSelect): Promise<boolean> {
  if (task.archived || !RESUMABLE.includes(task.status)) return false;
  if (takingOver.has(task.id)) return true;
  if (!sweepable({ id: task.id, status: task.status, note: task.duetPendingNote })) return false;
  const note = JSON.parse(task.duetPendingNote!) as PendingNote;
  if (note.asked) return false; // 上一个进程问到一半的：巡检只会来告诉用户
  try { if (heard(task.id, note.id)) return false; } catch { /* 记录读不了：读得成了还会接着谈 */ }
  return !await heldBack(task.id, false);
}

/** 只给测试用：同一个进程里模拟重启。 */
export const forgetHandledNotes = (): void => { handledHere.clear(); };

type Owing = { id: string; groupId: string | null; note: string | null };

/** 停在这几样上的才接着谈。 */
const RESUMABLE = ["awaiting_review", "done", "failed"];

/** 这一句还归系统管：停在闸口的，和收了口、这个进程还没交代过的；已经收过一轮的等用户定，这个进程正在问的不插手。 */
function sweepable(task: { id: string; status: string; note: string | null }): boolean {
  if (!task.note || !(task.status === "awaiting_review" || !handledHere.has(task.id))) return false;
  const { asked, askedBy } = JSON.parse(task.note) as PendingNote;
  return !asked || (asked === "now" && askedBy !== PROCESS);
}

/** 此刻该由系统来管的（sweepable）。`within` = 只看这几条。 */
async function owing(within?: string[]): Promise<Owing[]> {
  const rows = await db.select({ id: tasks.id, groupId: tasks.groupId, note: tasks.duetPendingNote, status: tasks.status }).from(tasks).where(and(
    isNotNull(tasks.duetPendingNote), eq(tasks.archived, false), within && inArray(tasks.id, within),
    inArray(tasks.status, RESUMABLE as TaskStatus[]),
  ));
  return rows.filter(sweepable);
}

/** 欠着的现在轮得到就接着谈；停着的留着（见文件头）。这一趟没办成的，之后每一次来问都会再办。 */
export async function sweepPendingNotes(within?: string[]): Promise<void> {
  if (!within) await resumeHeardLines().catch((error) => console.error("[navi] 讨论里收下的话没能清点，下一趟再来:", error));
  for (const task of await owing(within)) await startOwed(task);
}

const UNSURE_NOTE = "服务在这句话送给讨论者的当中断开了，说不清讨论者收没收到，没有自动再问一遍。它还留着：重试，或者再说一句，都会一起送过去。";

/** 上一个进程死在问它的当中：告诉用户，由他定。先说再记：记那一笔没成会重来，说过的不说第二遍。 */
async function tellUnsure(taskId: string, note: PendingNote): Promise<void> {
  if (readRows(taskId).at(-1)?.error !== UNSURE_NOTE) {
    await appendUnheardTurn(taskId, note.action.kind === "ask" && note.action.target === "B" ? "B" : "A", UNSURE_NOTE);
  }
  await db.update(tasks).set({ duetPendingNote: sql`json_set(${tasks.duetPendingNote}, '$.asked', 'ended')` }).where(isNote(taskId, note.id));
}

/** 起一条欠着的。返回时要么已经占到回合（谈多久不等），要么这一次没轮到。 */
async function startOwed({ id: taskId, groupId, note }: Owing): Promise<void> {
  try {
    if (isTurnClaimed(taskId)) return;
    const owed = owedNote(taskId, note);
    if (!owed) return void await settleGateNote(taskId, (JSON.parse(note!) as PendingNote).id); // 谈过了，只是账没清
    if (owed.asked) return void await tellUnsure(taskId, owed);
    if (await heldBack(taskId, false)) return;
    if ((await queueBlockers(taskId)).length) return;
    const claim = await claimLaunchTurn(taskId, groupId);
    if (!claim.ok) return;
    // 几趟巡检会叠在一起：从查出来到占到回合隔着好几步，别的那趟可能已经谈过、记了失败。占住之后没人再改得动，按此刻的重认一次。
    let still = false;
    try { still = (await owing([taskId])).length > 0; } finally { if (!still) releaseTurn(taskId, claim.turn); }
    if (!still) return;
    void seatThenStart(taskId, claim.turn, async (seat) => {
      const said = await pendingGateNote(taskId); // 占到之前可能又收下了一句、并在了一起
      if (!said) return;
      const seated = !!seat?.holdsQueued;
      const { resumeAtGate } = await import("./index.js");
      if (await resumeAtGate(taskId, said.action, { turnHeld: claim.turn, actingUserId: said.actingUserId, automatic: true, seated })) return;
      // 占着执行位时按的暂停把「排队中」退回了待办；它原来是在等人裁决，不是没开始。
      if (seated) await setTaskStatus(taskId, seat!.prevStatus as TaskStatus, { expectStatus: "backlog", quietAdvance: true });
      console.log(`[navi] 讨论 ${taskId} 停着或正忙，收下的意见先留着`);
    }, { slotGroup: groupId });
  } catch (error) {
    console.error(`[navi] 讨论 ${taskId} 收下的意见没能接着谈:`, error);
  }
}
