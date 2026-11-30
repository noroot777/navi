// 「重新整理某一天」的作业账（表在 db/schema-retro.ts 的 retro_redo）。
//
// 重整是先清后建：清掉那天的经过、决策和记账，那些回合回到「没整理」里，再一批批重新整理、最后重新收口。
// 一天的回合往往要好几批、好几分钟，中间可能遇上重启或执行器失败。所以作业和它走到哪一步都落库：
//   · queued  —— 还没清。重启后照样从清开始；
//   · cleared —— 已经清过。续跑只接着建，**不再清第二遍**（否则前面几批建好的又被清掉，失败一直重来就
//                永远走不到头）。建到哪由记账表自己说明：已经重新记过账的回合不会再被拿出来。
// 收口做完才删这一行。
import { and, asc, eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { retroRedo } from "../db/schema.js";
import { now } from "../util.js";

export type RedoJob = { projectId: string; day: string; phase: "queued" | "cleared" };

const where = (projectId: string, day: string) => and(eq(retroRedo.projectId, projectId), eq(retroRedo.day, day));

/** 排一次。同一天已经排着（不管走到哪一步）就不动它。 */
export async function queueRedo(projectId: string, day: string): Promise<void> {
  await db.insert(retroRedo).values({ projectId, day, phase: "queued", requestedAt: now() }).onConflictDoNothing();
}

export async function redoJobs(): Promise<RedoJob[]> {
  return (await db.select().from(retroRedo).orderBy(asc(retroRedo.requestedAt)))
    .map((row) => ({ projectId: row.projectId, day: row.day, phase: row.phase === "cleared" ? "cleared" : "queued" }));
}

/** 跟清那一下在同一个事务里记「清过了」：清了没记上，续跑就会再清一遍。 */
export async function markRedoCleared(writer: Pick<typeof db, "update">, projectId: string, day: string): Promise<void> {
  await writer.update(retroRedo).set({ phase: "cleared" }).where(where(projectId, day));
}

export async function finishRedo(projectId: string, day: string): Promise<void> {
  await db.delete(retroRedo).where(where(projectId, day));
}
