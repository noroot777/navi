// 用户选了「到此为止」、一个字都没补：没有活要交给执行者，只把决定记下，不叫醒它。提问收掉，自动预约上的复审同一笔
// 作罢（他自己手存的不动），任务停在原来的状态。执行者下一次因为别的话起跑时，开头会告诉它这件事是这么定的
// （prompts.ts `userDecisionNote`）。
//
// 补了话的、直接打字说的照旧送给执行者：那可能是新要求。任务没停在终态（队列里停着等答复的）也照旧送：那一问撤掉
// 之后它得有一轮来收尾，不然队列会把它当成该接着跑的。
import { and, eq } from "drizzle-orm";
import { adviceChoiceText } from "@navi/shared/review-advice";
import { bus } from "../bus.js";
import { db } from "../db/index.js";
import { reviewAdvices, type tasks } from "../db/schema.js";
import { dropFollowUpReservation } from "../free-review-reservations.js";
import type { ConclusionTransaction } from "../regression-conclusion-commit.js";
import { isTurnClaimed } from "../runs.js";
import { questionWaitMatches } from "../task-wait-ownership.js";
import { decideAdviceBy } from "./asked.js";
import type { AdviceRow } from "./store.js";

type TaskRow = typeof tasks.$inferSelect;

/** 那道题在读完之后、落库之前被别处定掉了：整笔不算。 */
export class AdviceMoved extends Error {}

const chosenStop = (row: Pick<AdviceRow, "question">, text: string): boolean =>
  !!row.question?.choices.some((choice) => choice.stop && adviceChoiceText(choice) === text);

/** 这一句是不是只要记下、不用叫醒执行者。`row` = 用户点名的那一次；从答题卡答的没有点名，按提问的占位找。 */
export async function haltsQuietly(task: TaskRow, text: string, row?: AdviceRow): Promise<boolean> {
  if (task.mode !== "single" || !["done", "failed", "canceled"].includes(task.status) || isTurnClaimed(task.id)) return false;
  if (row) return chosenStop(row, text);
  if (!questionWaitMatches(task)) return false;
  const asked = (await db.select().from(reviewAdvices).where(and(eq(reviewAdvices.taskId, task.id), eq(reviewAdvices.status, "awaiting_user"),
    eq(reviewAdvices.askedOccupancy, task.waitOwnership!.question!.occupancy)))).at(0);
  return !!asked && chosenStop(asked, text);
}

export async function haltAdvice(transaction: ConclusionTransaction, taskId: string,
  target: { adviceId: string } | { occupancy: string }, text: string): Promise<void> {
  if (!await decideAdviceBy(transaction, taskId, target, { id: null, text })) throw new AdviceMoved("这道题已经不在等你选了，刷新后再看");
  await dropFollowUpReservation(taskId, transaction);
}

/** 落库之后：等这一问的那几处接着走（排着的话、建在它上面的任务）。 */
export async function afterHalt(taskId: string): Promise<void> {
  bus.publish({ type: "task.review", taskId });
  const [{ flushPendingWhenTurnIdle }, { notePrerequisiteProgress }] = await Promise.all([import("../pending-messages.js"), import("../prerequisite-launch.js")]);
  flushPendingWhenTurnIdle(taskId);
  notePrerequisiteProgress(taskId);
}
