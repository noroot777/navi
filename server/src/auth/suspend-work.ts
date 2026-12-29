// 停用一个人时，这台机器上他名下还在动的东西（work 装配挂，user-routes.ts `onSuspend`）。§五 B7。
// Hub 上没有任务和日程，不加载这份 —— 它会把整套任务模块带进来。
import { and, eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { schedules, tasks } from "../db/schema.js";
import { adviceHolds } from "../advice/store.js";
import { requestStop, type StopOutcome } from "../stop-request.js";
import { isTurnClaimed } from "../runs.js";

/** 顾问那一轮正在收尾的停不住：等它收完，它接着要起的那一轮一露头就停。等不到就算没停住，不报进停掉的名单。 */
const CLOSING_WAIT_MS = 10_000;

async function stopForSuspension(taskId: string): Promise<StopOutcome> {
  let outcome = await requestStop(taskId);
  const deadline = Date.now() + CLOSING_WAIT_MS;
  while (outcome.kind === "closed" || (outcome.kind === "nothing" && (isTurnClaimed(taskId) || await adviceHolds(taskId)))) {
    if (Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
    outcome = await requestStop(taskId);
  }
  return outcome;
}

export async function stopWorkOfSuspended(userId: string): Promise<{ stoppedTasks: string[]; pausedSchedules: number }> {
  // 停任务走**现有 stop 语义**:先真杀进程,杀不到再落状态。只改数据库不停进程是
  // 已知事故模式(`docs/incidents.md`「只改数据库不停进程」)。
  const live = (await db.select().from(tasks).where(eq(tasks.ownerUserId, userId)))
    .filter((t) => t.status === "running" || t.status === "queued");
  const stopped: string[] = [];
  for (const task of live) {
    try {
      const outcome = await stopForSuspension(task.id);
      if (outcome.kind !== "closed" && outcome.kind !== "nothing") stopped.push(task.id);
    } catch (e) {
      console.warn(`[navi] 停用 ${userId} 时停不掉任务 ${task.id}:`, e);
    }
  }
  // 日程:暂停而不是删除。恢复启用后由本人自行续跑(§五)。
  const activeSchedules = await db
    .select({ id: schedules.id })
    .from(schedules)
    .where(and(eq(schedules.ownerUserId, userId), eq(schedules.enabled, true)));
  if (activeSchedules.length) {
    await db
      .update(schedules)
      .set({ enabled: false })
      .where(and(eq(schedules.ownerUserId, userId), eq(schedules.enabled, true)));
  }
  return { stoppedTasks: stopped, pausedSchedules: activeSchedules.length };
}
