// 任务做完之后，还有别人接着在它上面说话：审查、意见辩论、讨论、顾问看方向。它们都是旁路回合，任务状态一直是
// 「已完成」，只看状态就会把它当成停在那儿等用户。整批查一次，列表投影和「能不能现在把活交给它」读同一份。
import { and, eq, inArray } from "drizzle-orm";
import { adviceHolding } from "./advice/store.js";
import { db } from "./db/index.js";
import { freeReviewDebates, freeReviewRuns, reviewAdvices, tasks } from "./db/schema.js";

export type AsideTurn = "review" | "talk" | "advice";

/** 这批任务里，此刻被哪一种旁路占着；没有的不在里面。 */
export async function asideTurns(taskIds: string[]): Promise<Map<string, AsideTurn>> {
  if (!taskIds.length) return new Map();
  const [reviews, talks, advices] = await Promise.all([
    db.select({ taskId: freeReviewRuns.taskId }).from(freeReviewRuns)
      .where(and(inArray(freeReviewRuns.taskId, taskIds), eq(freeReviewRuns.status, "reviewing"))),
    db.select({ taskId: freeReviewDebates.taskId }).from(freeReviewDebates)
      .where(and(inArray(freeReviewDebates.taskId, taskIds), inArray(freeReviewDebates.status, ["running", "synthesizing"]))),
    db.select({ taskId: reviewAdvices.taskId }).from(reviewAdvices).innerJoin(tasks, eq(tasks.id, reviewAdvices.taskId))
      .where(and(inArray(reviewAdvices.taskId, taskIds), adviceHolding)),
  ]);
  return new Map([
    ...reviews.map((row) => [row.taskId, "review"] as const),
    ...talks.map((row) => [row.taskId, "talk"] as const),
    ...advices.map((row) => [row.taskId, "advice"] as const),
  ]);
}
