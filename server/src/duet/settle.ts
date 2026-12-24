// 讨论的状态怎么落。都在还占着回合锁的时候写完：锁一放开，下一步（停止、重试、接着谈）就按库里这一行判了。
import type { TaskStatus } from "@navi/shared";
import { bus } from "../bus.js";
import { CanceledRun, takeCanceled } from "../runs.js";
import { setTaskStatus } from "../status.js";
import { endAsking, RESUMABLE } from "./pending-note.js";

export async function setStatus(taskId: string, status: TaskStatus, opts?: { completion?: boolean }) {
  await setTaskStatus(taskId, status, opts);
}

// 一场跑着的讨论怎么收,都从这两个口子落,而且都在还占着回合锁的时候:只认「它此刻还在跑」。用户这当中按了停(落成
// canceled),迟到的失败、完成、等裁决都盖不过去。
const LIVE: TaskStatus[] = ["running", "awaiting_review"];

export async function settle(taskId: string, status: "done" | "awaiting_review", opts?: { completion?: boolean }): Promise<void> {
  if (!await setTaskStatus(taskId, status, { ...opts, expectStatus: LIVE })) throw new CanceledRun();
}

/**
 * 失败。人说的那句还没送到的,从此等用户定(pending-note.ts):先记它再落位,进程断在两笔之间,开机也不会自己去问。
 * `from` = 这一轮还没落成「在跑」,占到回合时停在哪儿:停在那儿没动过的才落失败,这当中被停下的不盖。
 */
export async function settleFailed(taskId: string, from?: TaskStatus): Promise<void> {
  await endAsking(taskId);
  await setTaskStatus(taskId, "failed", { expectStatus: from ? [from, "running"] : LIVE });
}

/** 没人点、开机自己接着谈的：CLI 起来了才落「在跑」。这当中用户按了停（落成 canceled），就不盖过去。 */
export async function resumeRunning(taskId: string): Promise<void> {
  if (!await setTaskStatus(taskId, "running", { expectStatus: RESUMABLE })) throw new CanceledRun();
}

/** `from` 见 settleFailed。从不抛:收尾没写成只能留给重启后的对账。 */
export async function failDuet(taskId: string, err: unknown, from?: TaskStatus): Promise<void> {
  try {
    // A manual stop unwinds here as CanceledRun → settle as canceled, not failed.
    if (err instanceof CanceledRun) {
      takeCanceled(taskId);
      await endAsking(taskId);
      await setStatus(taskId, "canceled");
      return;
    }
    bus.publish({
      type: "agent.event", taskId, sessionId: "", role: "voiceA",
      event: { kind: "error", message: String(err instanceof Error ? err.message : err) },
    });
    await settleFailed(taskId, from);
  } catch (error) {
    console.error(`[navi] 讨论 ${taskId} 没能收尾:`, error);
  }
}
