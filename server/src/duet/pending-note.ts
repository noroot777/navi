// 闸口上已经收下、还没写进讨论记录的那句意见（`tasks.duet_pending_note`）。
//
// 门只在内存里（gates.ts），讨论记录是文件，跟库都不在一笔事务里。只凭「门开了」就答「收下了」的话，进程在两者
// 之间没了，或记录那一下没写成，人说的话和随它交出去的附件就只剩一半。所以：
//   收下 = 这句话连同附件的归属写进库（acceptGateNote，一笔事务），然后才放门、才答请求；
//   了结 = 讨论者确认收下了它（launch.ts 的回执）：写进讨论记录、清掉，写不成的由 heard-lines.ts 补，不再当它欠着。
//          起跑前被停下、被拒收、说不上来，都还欠着。
// 没了结的由谁接着办：开机（resumePendingNotes）；这场讨论下一次走到收尾（重试、重跑都会，index.ts finishDiscussion）。
// 欠着的是「这句话没谈」，不是「准你自己跑起来」：开机接着谈是没人点的起跑，收下之后被停下、被按住的（noteResumeHold）
// 意见原样留着，等人重试、重跑或再说一句时一起谈。
// 死在「拿去问了、回执还没记下」当中的，说不清讨论者收没收到（asked）：开机不自己再问一遍，告诉用户，由他重试或再说一句。
import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { GateAction } from "@navi/shared";
import { db } from "../db/index.js";
import { tasks } from "../db/schema.js";
import { handoffBlockReason } from "../handoff-guard.js";
import { turnFreezeReason } from "../turn-freeze.js";
import { handUploads, type HandableUploads } from "../uploads.js";
import { id, now } from "../util.js";
import { heard, resumeHeardLines } from "./heard-lines.js";
import { appendUnsureTurn } from "./timeline.js";

export type GateNoteAction = Extract<GateAction, { kind: "inject" | "ask" }>;
export interface PendingNote {
  id: string; action: GateNoteAction; actingUserId: string | null;
  /** `now` = 正拿它去问讨论者，回执还没落定；`unsure` = 上一个进程死在这当中，已经告诉用户、等他定。 */
  asked?: "now" | "unsure";
  /** 盖 `now` 的是哪个进程：开机要告诉用户的是**上一个**进程死在当中的，不是这个进程正在问的。 */
  askedBy?: string;
}

const PROCESS = id();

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

/** `null` = 问过了、没送到，还欠着。 */
export async function markAsked(taskId: string, noteId: string, asked: PendingNote["asked"] | null): Promise<void> {
  const note = tasks.duetPendingNote;
  await db.update(tasks).set({ duetPendingNote: asked ? sql`json_set(${note}, '$.asked', ${asked}, '$.askedBy', ${PROCESS})` : sql`json_remove(${note}, '$.asked', '$.askedBy')` })
    .where(isNote(taskId, noteId));
}

/**
 * 这场讨论此刻不许自己接着谈的原因；null = 可以。占着回合锁问，按持久事实当场读：占到锁时一次，
 * CLI 起跑前最后一次（turn.ts）。
 * 停在闸口、或已经收口的才接着谈：停下的（canceled）是人说了别跑，排着的（backlog）等轮到它，验收过的不再动。按没按住跟队列、
 * 定时同一份判据（task-hold.ts）；接力出去的在那一头谈。`turnFreezeReason` 会消费撤回标记，排在最后。
 */
export async function noteResumeHold(taskId: string): Promise<string | null> {
  const task = (await db.select({ status: tasks.status, stage: tasks.stage, handoff: tasks.handoff }).from(tasks).where(eq(tasks.id, taskId))).at(0);
  if (!task) return "任务已删除";
  if (!["awaiting_review", "done", "failed"].includes(task.status)) return `讨论停在 ${task.status}`;
  if (task.stage === "accepted" || task.stage === "merged") return "讨论已经验收";
  return handoffBlockReason(task.handoff) ?? (await turnFreezeReason(taskId, true))?.reason ?? null;
}

const UNSURE_NOTE = "服务在这句话送给讨论者的当中断开了，说不清讨论者收没收到，没有自动再问一遍。它还留着：重试，或者再说一句，都会一起送过去。";

/** 开机：上一个进程收下、讨论者还没收到的，接着谈下去；停着的、说不清收没收到的留着（见文件头）。接口这时已经在收新的话了。 */
export async function resumePendingNotes(): Promise<void> {
  await resumeHeardLines().catch((error) => console.error("[navi] 讨论者收下的话没能接着补进记录:", error));
  const owed = await db.select({ id: tasks.id }).from(tasks).where(and(isNotNull(tasks.duetPendingNote), eq(tasks.archived, false)));
  for (const { id: taskId } of owed) {
    try {
      const stored = await storedNote(taskId);
      const note = owedNote(taskId, stored);
      if (!note) {
        if (stored) await settleGateNote(taskId, (JSON.parse(stored) as PendingNote).id);
      } else if (note.asked) {
        if (note.asked === "unsure" || note.askedBy === PROCESS) continue; // 已经说过了；这个进程正在问
        appendUnsureTurn(taskId, note.action.kind === "ask" && note.action.target === "B" ? "B" : "A", UNSURE_NOTE, now());
        await markAsked(taskId, note.id, "unsure");
      } else void (await import("./index.js")).resumeAtGate(taskId, note.action, { actingUserId: note.actingUserId, automatic: true })
        .then((resumed) => { if (!resumed) console.log(`[navi] 讨论 ${taskId} 停着或正忙，收下的意见先留着`); })
        .catch((error) => console.error(`[navi] 讨论 ${taskId} 收下的意见没能接着谈:`, error));
    } catch (error) {
      console.error(`[navi] 讨论 ${taskId} 收下的意见没能接着谈:`, error);
    }
  }
}
