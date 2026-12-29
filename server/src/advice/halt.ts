// 用户选了「到此为止」、一个字都没补：没有活要交给执行者，只把决定记下，不叫醒它。提问收掉，自动预约上的复审同一笔
// 作罢（他自己手存的不动），任务停在原来的状态。执行者下一次因为别的话起跑时，开头会告诉它这件事是这么定的
// （prompts.ts `userDecisionNote`）。
//
// 补了话的、直接打字说的照旧送给执行者：那可能是新要求。任务没停在终态（队列里停着等答复的）也照旧送：那一问撤掉
// 之后它得有一轮来收尾，不然队列会把它当成该接着跑的。
//
// 记的时候占着回合锁：执行者起跑是先占锁、再读有哪些决定要带上，所以要么它起跑时已经读得到这一条，要么锁占不到、
// 这句话照旧排给它。不会记下了却没有哪一轮带上。
import { eq } from "drizzle-orm";
import { adviceChoiceText } from "@navi/shared/review-advice";
import { bus } from "../bus.js";
import { db } from "../db/index.js";
import { reviewAdvices, tasks } from "../db/schema.js";
import { dropFollowUpReservation } from "../free-review-reservations.js";
import { handoffBlockReason } from "../handoff-guard.js";
import type { ConclusionTransaction } from "../regression-conclusion-commit.js";
import { claimOwnTurnWhenReady, releaseTurn } from "../runs.js";
import { questionWaitMatches } from "../task-wait-ownership.js";
import { decideAdviceBy, decisionIn, type Picked } from "./asked.js";
import type { AdviceRow } from "./store.js";

type TaskRow = typeof tasks.$inferSelect;

/** 那道题在读完之后、落库之前被别处定掉了：整笔不算。 */
export class AdviceMoved extends Error {}

const settled = (task: TaskRow): boolean => task.mode === "single" && ["done", "failed", "canceled"].includes(task.status);

/** 从答题卡答的没有点名是哪一次，按提问的占位找。 */
async function askedOn(task: TaskRow): Promise<AdviceRow | null> {
  if (!questionWaitMatches(task)) return null;
  return (await db.select().from(reviewAdvices).where(eq(reviewAdvices.askedOccupancy, task.waitOwnership!.question!.occupancy))).at(0) ?? null;
}

function stopsHere(row: AdviceRow | null, picked: Picked): boolean {
  if (row?.status !== "awaiting_user" || !row.question) return false;
  const { chosen } = decisionIn(row.question, picked);
  const choice = chosen === null ? undefined : row.question.choices[chosen - 1];
  return !!choice?.stop && adviceChoiceText(choice) === picked.text;
}

/**
 * 只要记下的就在这里记完，交回 `record` 的结果；该照旧送给执行者的交回 null。`row` = 用户点名的那一次。`record` 自己
 * 开事务，在里面调 `recordStop`；交给它的是占住锁之后重读的任务。
 */
export async function haltQuietly<T>(task: TaskRow, picked: Picked, row: AdviceRow | null, record: (task: TaskRow) => Promise<T>): Promise<T | null> {
  if (!settled(task) || !stopsHere(row ?? await askedOn(task), picked)) return null;
  const turn = await claimOwnTurnWhenReady(task.id, "status");
  if (!turn) return null;
  let result: T;
  try {
    const current = (await db.select().from(tasks).where(eq(tasks.id, task.id))).at(0);
    if (!current || current.archived || handoffBlockReason(current.handoff)) throw new AdviceMoved("任务刚刚归档或接力走了，刷新后再看");
    if (!settled(current)) return null;
    result = await record(current);
  } finally {
    releaseTurn(task.id, turn);
  }
  // 建在它上面的任务可能在等这一问；排着的话由放锁那一刻接着送。
  bus.publish({ type: "task.review", taskId: task.id });
  (await import("../prerequisite-launch.js")).notePrerequisiteProgress(task.id);
  return result;
}

export async function recordStop(transaction: ConclusionTransaction, taskId: string,
  target: { adviceId: string } | { occupancy: string }, picked: Picked): Promise<void> {
  if (!await decideAdviceBy(transaction, taskId, target, { ...picked, id: null })) throw new AdviceMoved("这道题已经不在等你选了，刷新后再看");
  await dropFollowUpReservation(taskId, transaction);
}
