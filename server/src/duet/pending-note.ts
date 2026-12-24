// 闸口上已经收下、还没写进讨论记录的那句意见（`tasks.duet_pending_note`）。
//
// 门只在内存里（gates.ts），讨论记录是文件，跟库都不在一笔事务里。只凭「门开了」就答「收下了」的话，进程在两者
// 之间没了，或记录那一下没写成，人说的话和随它交出去的附件就只剩一半。所以：
//   收下 = 这句话连同附件的归属写进库（acceptGateNote，一笔事务），然后才放门、才答请求；
//   了结 = 讨论者确认收下了它（launch.ts 的回执），这时才写进讨论记录、清掉。起跑前被停下、被拒收、说不上来，都还欠着。
// 没了结的由谁接着办：开机（resumePendingNotes），按住它的那边放开、它所在的队列空出来、调度 tick（sweepPendingNotes）；
// 这场讨论下一次走到收尾（重试、继续、重跑都会，index.ts finishDiscussion）。没人点的这几种都从 startOwed 一处起跑：跟别的
// 自动起跑一样要轮得到它（前面的没完、同队有人在跑、同组名额满了都不起），轮不到就留在库里等下一次来问。
// 欠着的是「这句话没谈」，不是「准你自己跑起来」：开机接着谈是没人点的起跑，收下之后被停下、被按住的（noteResumeHold）
// 意见原样留着，等人重试、重跑或再说一句时一起谈。
// 记录里那一行带着这句话的 id，它才是「谈过了」的凭据：清掉那一笔没写成，读的时候照样认得出来（recorded），不说第二遍。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { and, eq, inArray, isNotNull, or, sql, type SQL } from "drizzle-orm";
import type { GateAction, TaskStatus } from "@navi/shared";
import { db } from "../db/index.js";
import { tasks } from "../db/schema.js";
import { RUNS_DIR } from "../paths.js";
import { handoffBlockReason } from "../handoff-guard.js";
import { claimLaunchTurn } from "../launch-capacity.js";
import { seatThenStart } from "../queue-seat.js";
import { queueBlockers } from "../queues.js";
import { isTurnClaimed } from "../runs.js";
import { setTaskStatus } from "../status.js";
import { freezeFacts, takeFreeze } from "../turn-freeze.js";
import { handUploads, type HandableUploads } from "../uploads.js";
import { id } from "../util.js";

export type GateNoteAction = Extract<GateAction, { kind: "inject" | "ask" }>;
export interface PendingNote { id: string; action: GateNoteAction; actingUserId: string | null }

/** 已经写进讨论记录 = 讨论者收下过。读不了往外抛：当成「没写过」就会再说一遍。 */
function recorded(taskId: string, noteId: string): boolean {
  try {
    return readFileSync(join(RUNS_DIR, taskId, "transcript.jsonl"), "utf8").includes(`"noteId":"${noteId}"`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function owedNote(taskId: string, raw: string | null | undefined): PendingNote | null {
  const note = raw ? JSON.parse(raw) as PendingNote : null;
  return note && !recorded(taskId, note.id) ? note : null;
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

export async function pendingGateNote(taskId: string): Promise<PendingNote | null> {
  const row = (await db.select({ note: tasks.duetPendingNote }).from(tasks).where(eq(tasks.id, taskId))).at(0);
  return owedNote(taskId, row?.note);
}

/** `noteId` 那一句谈过了；不带 = 用户不等它、直接收了这场讨论。迟到的确认只清自己那一句，不碰后来又收下的。 */
export async function settleGateNote(taskId: string, noteId?: string): Promise<void> {
  await db.update(tasks).set({ duetPendingNote: null })
    .where(and(eq(tasks.id, taskId), noteId ? sql`json_extract(${tasks.duetPendingNote}, '$.id') = ${noteId}` : undefined));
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
  if (!["awaiting_review", "done", "failed", ...(seated ? ["queued"] : [])].includes(task.status)) return `讨论停在 ${task.status}`;
  if (task.stage === "accepted" || task.stage === "merged") return "讨论已经验收";
  return handoffBlockReason(task.handoff) ?? (await freezeFacts(taskId, true))?.reason ?? null;
}

/**
 * 开机要接着谈、还没真的谈起来的：收了口的（完成、失败）只有开机才自己接着谈，光看库里的状态，分不出它是在等着谈，还是补谈过、
 * 又没谈成的（那种等人重试）。没轮到、被按住、占到了锁却在开工前撤回，都还在等。进程没了不用记，下次开机会重新来认。
 */
const waitingStart = new Set<string>();
/** 这场讨论真的有一句起来了（turn.ts，不管谁起的），或者没起来、已经按失败了结（run-state.ts）。 */
export const noteStarted = (taskId: string): void => { waitingStart.delete(taskId); };

/** 开机：上一个进程收下、讨论者还没收到的，接着谈下去；停着的留着（见文件头）。 */
export async function resumePendingNotes(): Promise<void> {
  for (const task of await owing()) await startOwed(task, true);
}

/** 停在闸口、还欠着一句的，和开机时没谈起来的：现在轮得到就接着谈。`within` = 只看这几条。 */
export async function sweepPendingNotes(within?: string[]): Promise<void> {
  for (const task of await owing(or(eq(tasks.status, "awaiting_review"), inArray(tasks.id, [...waitingStart])), within)) await startOwed(task);
}

type Owing = { id: string; groupId: string | null };

function owing(which?: SQL, within?: string[]): Promise<Owing[]> {
  return db.select({ id: tasks.id, groupId: tasks.groupId }).from(tasks)
    .where(and(isNotNull(tasks.duetPendingNote), eq(tasks.archived, false), which, within && inArray(tasks.id, within)));
}

/** 起一条欠着的。返回时要么已经占到回合（谈多久不等），要么这一次没轮到。 */
async function startOwed({ id: taskId, groupId }: Owing, boot = false): Promise<void> {
  try {
    if (!await pendingGateNote(taskId)) return void (boot && await settleGateNote(taskId)); // 谈过了，只是账没清
    if (isTurnClaimed(taskId)) return;
    if (boot) waitingStart.add(taskId);
    if (await heldBack(taskId, false)) return;
    if ((await queueBlockers(taskId)).length) return;
    const claim = await claimLaunchTurn(taskId, groupId);
    if (!claim.ok) return;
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
