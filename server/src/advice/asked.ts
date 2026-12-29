// 顾问摆给用户的那道选择题，跟任务上的提问、跟用户说的那句话怎么对上。
//
// 只认身份，不认文字，也不认「任务上最近的那一条」。一次顾问记录上记着两个：
//  · `asked_occupancy` —— 摆成了任务上的哪一次提问（task-wait-ownership.ts 每次提问一个随机占位）。题面相同、选项不同
//    的两道题是两次提问，旧页面上点的选项带着旧的占位，答不到新题上。
//  · `decision_message_id` —— 哪一条待发送消息在定它。撤回、送达都从消息 id 找回来：用户另发一句一样的话、再撤回，
//    跟它没有关系。
//
// 什么时候算定了：
//  · 点选项、在问答卡上答 —— 话落库的那一笔就定（`decideAdviceBy`），执行者起没起跑都一样，再选一次只会落空；选的是
//    到此为止的没有话要送，那一笔只记决定（halt.ts）；
//  · 直接打的一句 —— 起跑时先记下「这句是冲着这道题来的」（`linkAdviceReply`），送达落账（pending-messages.ts
//    `markSent`）那一笔里才定（`decideDeliveredReplies`）。没送进去的不算；落账没写成会一直重试，决定跟着它走。
// 还没送出去就撤回的，题回去等他重新选（`reopenAdviceDecision`）。
//
// 任务又提了新问题（登记新占位的那一笔），摆着的那道就作废。看驳回的走裁定、不占提问：裁定落库的那一笔里了结它
// （`settleDisputeAdvice`），按那一轮认。
import { and, desc, eq, exists, gte, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import type { FreeReviewDisputeResolution } from "@navi/shared";
import { adviceChoiceText, type AdviceQuestion } from "@navi/shared/review-advice";
import { db } from "../db/index.js";
import { reviewAdvices, scheduledMessages } from "../db/schema.js";
import type { ConclusionTransaction } from "../regression-conclusion-commit.js";
import { now } from "../util.js";

/** 已经摆出去、还没人选的；正要摆的那一道还欠着账（`resume_epoch` 非空），不在其列。 */
const asked = (taskId: string) => and(eq(reviewAdvices.taskId, taskId), eq(reviewAdvices.status, "awaiting_user"),
  ne(reviewAdvices.trigger, "dispute"), isNull(reviewAdvices.resumeEpoch));

export async function supersedeAskedAdvices(transaction: ConclusionTransaction, taskId: string): Promise<void> {
  await transaction.update(reviewAdvices)
    .set({ status: "superseded", endedNote: "还没有定，任务又提了一个新问题" }).where(asked(taskId));
}

/**
 * 用户定了什么。`chosen` = 他点的第几个（从 1 起），null = 没选、自己写的；点选项的地方手里就有编号，直接给。只有一句话
 * 可看的（答题卡、手机、直接打的）不给，由 `decisionIn` 认。
 */
export type Picked = { text: string; chosen?: number | null };

/**
 * 只有一句话时算他选了哪个：答题卡把勾的那一项原样写成第一行、补的话接在下面，照这个样子认。勾了几项、把选项的话夹在
 * 自己的句子里（多半是在说不要它），都不算选了，只留原话。
 */
export function decisionIn(question: AdviceQuestion, { text, chosen }: Picked) {
  const said = text.replace(/^【答复】\s*/, "").trim();
  const userReply = said.slice(0, 4_000);
  if (chosen !== undefined) return { chosen, userReply };
  const lines = question.choices.map((choice) => `\n${adviceChoiceText(choice)}\n`);
  const ticked = lines.filter((line) => `\n${said}\n`.includes(line));
  return { chosen: ticked.length === 1 && `\n${said}\n`.startsWith(ticked[0]!) ? lines.indexOf(ticked[0]!) + 1 : null, userReply };
}

/** `id` 为 null = 没有话要送给执行者，只记决定（halt.ts）。 */
type Message = Picked & { id: string | null };

async function decide(transaction: ConclusionTransaction, which: SQL, message: Message): Promise<string | null> {
  const row = (await transaction.select().from(reviewAdvices).where(which)).at(0);
  if (!row?.question) return null;
  await transaction.update(reviewAdvices).set({
    status: "decided", decidedBy: "user", decidedAt: now(), ...decisionIn(row.question, message), decisionMessageId: message.id,
    quiet: message.id === null, briefPending: true, handedAt: null,
  }).where(eq(reviewAdvices.id, row.id));
  return row.taskId;
}

/** 用户点名定了哪一道（点了它的选项），或者答了哪一次提问；`message` 跟着这一笔落库。那一道已经不在等他，交回 false。 */
export async function decideAdviceBy(transaction: ConclusionTransaction, taskId: string,
  target: { adviceId: string } | { occupancy: string }, message: Message): Promise<boolean> {
  return !!await decide(transaction, and(asked(taskId), "adviceId" in target
    ? eq(reviewAdvices.id, target.adviceId) : eq(reviewAdvices.askedOccupancy, target.occupancy))!, message);
}

/**
 * 用户没点选项、直接打的一句要送进去了：记下它是冲着摆着的哪一道来的，交回那一道和这句话等于定了什么（落库要等送达，
 * 两处按同一条消息的原文认）。写在摆题之前的（顾问还在看的时候排下的）不是在答它，不记。
 */
export async function linkAdviceReply(taskId: string, messageId: string): Promise<typeof reviewAdvices.$inferSelect | null> {
  const row = (await db.update(reviewAdvices).set({ decisionMessageId: messageId }).where(and(asked(taskId), exists(
    db.select({ one: sql`1` }).from(scheduledMessages).where(and(eq(scheduledMessages.id, messageId),
      or(isNull(reviewAdvices.askedAt), gte(scheduledMessages.createdAt, reviewAdvices.askedAt)))),
  ))).returning()).at(0);
  if (!row?.question) return null;
  const message = (await db.select({ text: scheduledMessages.text }).from(scheduledMessages).where(eq(scheduledMessages.id, messageId))).at(0);
  return { ...row, ...decisionIn(row.question, { text: message?.text ?? "" }) };
}

/** 这几条确认送到了：其中冲着某一道题来的，那一道就此定下来。交回动了哪些任务。 */
export async function decideDeliveredReplies(transaction: ConclusionTransaction, sent: readonly { id: string; text: string }[]): Promise<string[]> {
  const moved: string[] = [];
  for (const message of sent) {
    const taskId = await decide(transaction, and(eq(reviewAdvices.decisionMessageId, message.id), eq(reviewAdvices.status, "awaiting_user"))!, message);
    if (taskId) moved.push(taskId);
  }
  return moved;
}

/** 那条消息还没送出去就撤回了：是拿它选的（执行者也没从别处听说），题回去等他重新选；是拿它推翻顾问的，就当没推翻过。 */
export async function reopenAdviceDecision(transaction: ConclusionTransaction, messageId: string): Promise<boolean> {
  const reopened = await transaction.update(reviewAdvices)
    .set({ status: "awaiting_user", decidedBy: null, decidedAt: null, chosen: null, userReply: null, decisionMessageId: null, briefPending: false })
    .where(and(eq(reviewAdvices.decisionMessageId, messageId), eq(reviewAdvices.status, "decided"), eq(reviewAdvices.decidedBy, "user"),
      eq(reviewAdvices.briefPending, true), isNull(reviewAdvices.handedAt)))
    .returning({ id: reviewAdvices.id });
  const kept = await transaction.update(reviewAdvices).set({ overturnedAt: null, overturnNote: null, decisionMessageId: null })
    .where(and(eq(reviewAdvices.decisionMessageId, messageId), eq(reviewAdvices.decidedBy, "advisor"))).returning({ id: reviewAdvices.id });
  return reopened.length + kept.length > 0;
}

/** 用户对顾问那道题的最新决定是不是到此为止，而且是在 `since`（预约挂上）之后定的；为空 = 比顾问还早的预约。看驳回的走裁定，不算。 */
export async function userStoppedSince(taskId: string, since: string | null): Promise<boolean> {
  const row = (await db.select().from(reviewAdvices).where(and(eq(reviewAdvices.taskId, taskId), eq(reviewAdvices.status, "decided"),
    eq(reviewAdvices.decidedBy, "user"), ne(reviewAdvices.trigger, "dispute"))).orderBy(desc(reviewAdvices.decidedAt)).limit(1)).at(0);
  return !!row?.decidedAt && (since === null || row.decidedAt >= since) && row.chosen !== null && !!row.question?.choices[row.chosen - 1]?.stop;
}

/** 一条驳回由用户裁掉了（在哪个表面点的都算），对应那次顾问不再等他。`resolution` 为 null = 又派了新一轮审查，被取代。 */
export async function settleDisputeAdvice(transaction: ConclusionTransaction, taskId: string,
  target: { runId: string; round: number }, resolution: FreeReviewDisputeResolution | null): Promise<void> {
  const rows = await transaction.select().from(reviewAdvices).where(and(eq(reviewAdvices.taskId, taskId), eq(reviewAdvices.trigger, "dispute"),
    eq(reviewAdvices.runId, target.runId), eq(reviewAdvices.round, target.round), eq(reviewAdvices.status, "awaiting_user")));
  for (const row of rows) {
    const at = row.question?.choices.findIndex((choice) => choice.resolution === resolution) ?? -1;
    await transaction.update(reviewAdvices).set(resolution
      ? { status: "decided", decidedBy: "user", decidedAt: now(), chosen: at < 0 ? null : at + 1 }
      : { status: "superseded", endedNote: "还没有定，又派了新一轮审查" }).where(eq(reviewAdvices.id, row.id));
  }
}
