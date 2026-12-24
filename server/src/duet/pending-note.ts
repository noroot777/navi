// 闸口上已经收下、还没写进讨论记录的那句意见（`tasks.duet_pending_note`）。
//
// 门只在内存里（gates.ts），讨论记录是文件，跟库都不在一笔事务里。只凭「门开了」就答「收下了」的话，进程在两者
// 之间没了，或记录那一下没写成，人说的话和随它交出去的附件就只剩一半。所以：
//   收下 = 这句话连同附件的归属写进库（acceptGateNote，一笔事务），然后才放门、才答请求；
//   了结 = 回炉那一轮的 CLI 真起来了、它写进了讨论记录（index.ts reDiscuss），这时才清掉。起跑前被停下就还欠着。
// 没了结的由谁接着办：开机（resumePendingNotes）；这场讨论下一次走到收尾（重试、重跑都会，index.ts finishDiscussion）。
// 欠着的是「这句话没谈」，不是「准你自己跑起来」：开机接着谈是没人点的起跑，收下之后被停下、被按住的（noteResumeHold）
// 意见原样留着，等人重试、重跑或再说一句时一起谈。
// 写进记录和清掉之间也有一道缝，记录那一行带着这句话的 id，开机时凭它认出「已经写过」，不再说第二遍。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { and, eq, isNotNull } from "drizzle-orm";
import type { GateAction } from "@navi/shared";
import { db } from "../db/index.js";
import { tasks } from "../db/schema.js";
import { RUNS_DIR } from "../paths.js";
import { handoffBlockReason } from "../handoff-guard.js";
import { turnFreezeReason } from "../turn-freeze.js";
import { handUploads, type HandableUploads } from "../uploads.js";
import { id } from "../util.js";

export type GateNoteAction = Extract<GateAction, { kind: "inject" | "ask" }>;
export interface PendingNote { id: string; action: GateNoteAction; actingUserId: string | null }

/** 上一句收下了还没谈（那一轮没走到写进记录就断了）：两句并成一句一起谈，哪句都不丢。 */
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
    const action = row?.note ? joined((JSON.parse(row.note) as PendingNote).action, said) : said;
    await transaction.update(tasks).set({ duetPendingNote: JSON.stringify({ id: id(), action, actingUserId } satisfies PendingNote) })
      .where(eq(tasks.id, taskId));
    await handUploads(handed, taskId, transaction);
    return action;
  }, { behavior: "immediate" });
}

export async function pendingGateNote(taskId: string): Promise<PendingNote | null> {
  const row = (await db.select({ note: tasks.duetPendingNote }).from(tasks).where(eq(tasks.id, taskId))).at(0);
  return row?.note ? JSON.parse(row.note) as PendingNote : null;
}

/** 它已经写进讨论记录了，或者用户不等它、直接收了这场讨论。 */
export async function settleGateNote(taskId: string): Promise<void> {
  await db.update(tasks).set({ duetPendingNote: null }).where(eq(tasks.id, taskId));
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

/** 开机：上一个进程收下、还没写进讨论记录的，接着谈下去；停着的留着（见文件头）。 */
export async function resumePendingNotes(): Promise<void> {
  const owed = await db.select({ id: tasks.id }).from(tasks).where(and(isNotNull(tasks.duetPendingNote), eq(tasks.archived, false)));
  for (const { id: taskId } of owed) {
    try {
      const note = await pendingGateNote(taskId);
      if (!note) continue;
      const transcript = join(RUNS_DIR, taskId, "transcript.jsonl");
      if (existsSync(transcript) && readFileSync(transcript, "utf8").includes(`"noteId":"${note.id}"`)) await settleGateNote(taskId);
      else void (await import("./index.js")).resumeAtGate(taskId, note.action, { actingUserId: note.actingUserId, automatic: true })
        .then((resumed) => { if (!resumed) console.log(`[navi] 讨论 ${taskId} 停着或正忙，收下的意见先留着`); })
        .catch((error) => console.error(`[navi] 讨论 ${taskId} 收下的意见没能接着谈:`, error));
    } catch (error) {
      console.error(`[navi] 讨论 ${taskId} 收下的意见没能接着谈:`, error);
    }
  }
}
