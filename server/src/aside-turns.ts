// 任务做完之后，还有别人接着在它上面说话：审查、意见辩论、讨论、顾问看方向。它们都是旁路回合，任务状态一直是
// 「已完成」，只看状态就会把它当成停在那儿等用户。此刻归谁只在这里算一次：投影成 `Task.aside`，冲突标记和「解决」
// 都照它收起。
//
// 跟「把冲突交给任务自己解」是两头互斥的：两边登记时都拿着同一把 free-workflow-lock，拿到之后各查对方登记过没有
// —— 交接那头查 asideTurns（merge-conflict-handoff.ts），用户起旁路这头查 conflictHandoffQueued（conflict-ledger.ts）。
// 不由用户起的旁路（按预约开审）不为它让路，由交接起跑前最后一问收住（conflict-delivery.ts）。
import { and, eq, inArray, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/sqlite-core";
import type { TaskAside } from "@navi/shared";
import { adviceHolding } from "./advice/store.js";
import { db } from "./db/index.js";
import { freeReviewDebates, freeReviewRuns, reviewAdvices, tasks } from "./db/schema.js";

/** 交给任务解冲突被挡下时的说法。 */
export const ASIDE_REFUSAL: Record<TaskAside, string> = {
  review: "审查正在进行，审完再让它解冲突",
  talk: "这个任务上正在讨论，说完再让它解冲突",
  advice: "顾问正在看这个任务的方向，看完再让它解冲突",
};

/**
 * 这批任务里，此刻被哪一种旁路占着；没有的不在里面。一条语句读完：审查收尾和记下「去问顾问」是同一笔，分开读会
 * 正好落在两者中间，两头都看不见。
 */
export async function asideTurns(taskIds: string[]): Promise<Map<string, TaskAside>> {
  if (!taskIds.length) return new Map();
  const ids = sql`(select value from json_each(${JSON.stringify(taskIds)}))`;
  const rows = await unionAll(
    db.select({ taskId: freeReviewDebates.taskId, aside: sql<TaskAside>`'talk'` }).from(freeReviewDebates)
      .where(and(inArray(freeReviewDebates.taskId, ids), inArray(freeReviewDebates.status, ["running", "synthesizing"]))),
    db.select({ taskId: freeReviewRuns.taskId, aside: sql<TaskAside>`'review'` }).from(freeReviewRuns)
      .where(and(inArray(freeReviewRuns.taskId, ids), eq(freeReviewRuns.status, "reviewing"))),
    db.select({ taskId: reviewAdvices.taskId, aside: sql<TaskAside>`'advice'` }).from(reviewAdvices)
      .innerJoin(tasks, eq(tasks.id, reviewAdvices.taskId)).where(and(inArray(reviewAdvices.taskId, ids), adviceHolding)),
  );
  return new Map(rows.map((row) => [row.taskId, row.aside]));
}
