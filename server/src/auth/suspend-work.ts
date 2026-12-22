// 停用一个人时，这台机器上他名下还在动的东西（work 装配挂，user-routes.ts `onSuspend`）。§五 B7。
// Hub 上没有任务和日程，不加载这份 —— 它会把整套任务模块带进来。
import { and, eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { schedules, tasks } from "../db/schema.js";
import { stopTask } from "../runs.js";
import { setTaskStatus } from "../status.js";

export async function stopWorkOfSuspended(userId: string): Promise<{ stoppedTasks: string[]; pausedSchedules: number }> {
  // 停任务走**现有 stop 语义**:先真杀进程,杀不到再落状态。只改数据库不停进程是
  // 已知事故模式(`docs/incidents.md`「只改数据库不停进程」)。
  const live = (await db.select().from(tasks).where(eq(tasks.ownerUserId, userId)))
    .filter((t) => t.status === "running" || t.status === "queued");
  const stopped: string[] = [];
  for (const task of live) {
    try {
      if (!stopTask(task.id)) await setTaskStatus(task.id, "canceled");
      stopped.push(task.id);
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
