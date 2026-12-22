// 任务快照上的**后台事实**变了（前置那一格、和目标分支冲突那一格），任务行自己一个字都没动：推一格后台水位
// （`task_background_revisions`）再重发快照。不推的话前端拿到的新快照跟手里那份 updatedAt 一样，会被当成旧的
// 丢掉（web/src/lib/taskSnapshot.ts）。
import { eq, sql } from "drizzle-orm";
import { db } from "./db/index.js";
import { taskBackgroundRevisions, tasks } from "./db/schema.js";

export async function republishTaskView(taskIds: string[]): Promise<void> {
  const ids = [...new Set(taskIds)];
  if (!ids.length) return;
  for (const taskId of ids) {
    await db.insert(taskBackgroundRevisions).values({ taskId, revision: 1 })
      .onConflictDoUpdate({ target: taskBackgroundRevisions.taskId, set: { revision: sql`${taskBackgroundRevisions.revision} + 1` } });
  }
  const { publishTaskUpdated } = await import("./task-store.js");
  for (const taskId of ids) {
    const exists = (await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId))).length;
    if (!exists) continue;
    republishing.set(taskId, (republishing.get(taskId) ?? 0) + 1);
    try { await publishTaskUpdated(taskId); }
    finally {
      const left = (republishing.get(taskId) ?? 1) - 1;
      if (left) republishing.set(taskId, left); else republishing.delete(taskId);
    }
  }
}

// 这里自己重发的那几条快照不再往下游传：听 `task.updated` 的几处看的是任务本身变没变，不看这几格。
// 传下去，前置那边会让一次变化沿着整条链白跑一遍，冲突预演那边会自己叫自己。
const republishing = new Map<string, number>();
export const isRepublishingView = (taskId: string): boolean => republishing.has(taskId);
