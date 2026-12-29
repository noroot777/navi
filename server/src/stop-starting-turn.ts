import { waitForTurnIdle, whenTurnIdle } from "./turn-lock.js";
import { turnReclaimStatus } from "./turn-lock-reclaim.js";
import { noteSystemNotice, noteUserActionOutcome } from "./user-action-rejection.js";

const watching = new Set<string>();

/**
 * 停止已经接下、却没有进程可杀：等停下的那一把回合锁空出来，如实说等没等到。这里只看不动 —— 停什么、状态写不写
 * canceled 都已经定了（stop-request.ts），`stop` 就是那边的结果：停的是哪一把（null = 当时没有回合），canceled 写上了没有。
 * 不传 = 此刻占着的那一把、已经写上。
 */
export async function stopStartingTurn(taskId: string, timeoutMs = 3_000, stop?: { seq: number | null; landed: boolean }): Promise<{
  stopped: true; note: string; strandedTurn: boolean;
}> {
  const before = turnReclaimStatus(taskId);
  const seq = stop ? stop.seq : before.kind === "absent" ? null : before.turn.seq;
  const landed = stop?.landed ?? true;
  // 占着的已经是别的回合：不等它，也不拿它说事。
  if (before.kind !== "absent" && before.turn.seq === seq) await waitForTurnIdle(taskId, timeoutMs);
  const current = turnReclaimStatus(taskId);
  if (current.kind === "absent") {
    return {
      stopped: true, strandedTurn: false,
      note: landed ? "没有存活的 agent 进程，已标记为 canceled；回合占位当前已空闲，现在可以重新运行"
        : "这一轮在启动前就撤回了，任务状态没有另外改动；回合占位当前已空闲，现在可以重新运行",
    };
  }
  if (seq !== current.turn.seq) {
    return {
      stopped: true, strandedTurn: false,
      note: "停止时等待的那次回合占位已结束，目前已有另一轮接手；请以当前任务状态为准",
    };
  }
  const nextStep = current.kind === "eligible"
    ? "当前满足手动放开的判据，页面提供「放开回合占位」开关；放开前请确认并行修改工作区的风险"
    : `当前不提供手动放开：${current.reason}。请等待这一轮自行结束`;
  const note = `${landed ? "任务已标记为 canceled" : "停止已经接下"}；本次停止等待结束时，回合占位仍被持有，点运行仍会被挡回。${nextStep}`;
  const persisted = noteUserActionOutcome(taskId, "停止", "incomplete", note);
  const key = `${taskId}:${current.turn.claimedAt}:${current.turn.seq}`;
  if (!watching.has(key)) {
    watching.add(key);
    whenTurnIdle(taskId, () => {
      watching.delete(key);
      void persisted.then(() => noteSystemNotice(
        taskId, `stop-released:${key}`, "停止后的回合占位已释放",
        "停止请求等待的那次回合占位已经释放；先前“仍被持有”的状态已结束。若又开始了新回合，请以当前任务状态为准。",
      )).catch((error) => console.warn(`[navi] 停止后的占位释放留痕失败 task=${taskId}:`, error));
    });
  }
  await persisted;
  return { stopped: true, note, strandedTurn: true };
}
