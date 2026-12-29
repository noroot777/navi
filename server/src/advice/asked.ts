// 顾问摆给用户的那道选择题，跟任务上「此刻在问什么」的对应关系。
//
// 任务上同一时刻只有一道提问。顾问那道摆出去之后任务又提了新问题，它就不再是用户眼前的那一道：写新提问的同一笔
// 事务里把它作废。于是「顾问记录还在等用户、任务上也有提问」就等于「问的正是它」，点旧选项答不到新问题上。
import { and, eq, isNull, ne } from "drizzle-orm";
import { reviewAdvices } from "../db/schema.js";
import type { ConclusionTransaction } from "../regression-conclusion-commit.js";

/** 已经摆出去、还没人选的都作废；正要摆的那一道还欠着账（`resume_epoch` 非空），不在其列。看驳回的走裁定，不占提问。 */
export async function supersedeAskedAdvices(transaction: ConclusionTransaction, taskId: string): Promise<boolean> {
  const moved = await transaction.update(reviewAdvices)
    .set({ status: "superseded", endedNote: "还没有定，任务又提了一个新问题" })
    .where(and(eq(reviewAdvices.taskId, taskId), eq(reviewAdvices.status, "awaiting_user"),
      ne(reviewAdvices.trigger, "dispute"), isNull(reviewAdvices.resumeEpoch)))
    .returning({ id: reviewAdvices.id });
  return moved.length > 0;
}
