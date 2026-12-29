// 顾问摆给用户的那道选择题，跟任务上「此刻在问什么」、跟「用户说的那句话」的对应关系。
//
// 两条不变量，都靠同一笔事务成立，不靠事后倒认：
//  ① 任务上同一时刻只有一道提问。任务又提了新问题（task-wait-ownership.ts 登记新占位的那一笔），顾问那道就作废。
//     于是「顾问记录还在等用户、任务上也有提问」就等于「问的正是它」，点旧选项答不到新问题上。
//  ② 用户的话被收下，和「他已经定了」是同一笔。收下有三处：答复认领提问（task-question-record.ts）、提问已被撤掉
//     之后从选项里选（answer.ts）、直接打的一句被执行者收下（task-question-supersede.ts、task-steer.ts）。所以话已经
//     收下、执行者还没起跑的那一段里，再选一次只会落空，不会有两句相反的话排在一起。
//
// 看驳回的那种走裁定、不占提问：裁定落库的那一笔里了结它（`settleDisputeAdvice`），同一个道理。
import { and, eq, isNull, ne } from "drizzle-orm";
import type { FreeReviewDisputeResolution } from "@navi/shared";
import { adviceChoiceText, adviceQuestionText, type AdviceQuestion } from "@navi/shared/review-advice";
import { reviewAdvices } from "../db/schema.js";
import type { ConclusionTransaction } from "../regression-conclusion-commit.js";
import { now } from "../util.js";

/** 已经摆出去、还没人选的；正要摆的那一道还欠着账（`resume_epoch` 非空），不在其列。 */
const asked = (taskId: string) => and(eq(reviewAdvices.taskId, taskId), eq(reviewAdvices.status, "awaiting_user"),
  ne(reviewAdvices.trigger, "dispute"), isNull(reviewAdvices.resumeEpoch));

export async function supersedeAskedAdvices(transaction: ConclusionTransaction, taskId: string): Promise<void> {
  await transaction.update(reviewAdvices)
    .set({ status: "superseded", endedNote: "还没有定，任务又提了一个新问题" }).where(asked(taskId));
}

/** 用户那句话本身：去掉答复消息前面的标记。 */
const spoken = (text: string): string => text.replace(/^【答复】\s*/, "").trim().slice(0, 4_000);

/** 这句话等于定了什么：认得出是哪个选项就记第几个，认不出就只留原话。 */
export function decisionIn(question: AdviceQuestion, text: string) {
  const said = spoken(text);
  const texts = question.choices.map(adviceChoiceText);
  const first = texts.findIndex((choice) => said.startsWith(choice));
  const at = first < 0 ? texts.findIndex((choice) => said.includes(choice)) : first;
  return { chosen: at < 0 ? null : at + 1, userReply: said };
}

/**
 * 用户的这句话收下了：摆着的那道题就此定下来。没有摆着的题、或者已经被别的一句定过了，交回 false。
 * `question` = 这句话答的（或顶掉的）那道提问的题面，不是顾问那道就不算数；null = 提问已经不在任务上。
 * `told` = 来龙去脉已经随这句话一起交给执行者了。
 */
export async function decideAskedAdvice(transaction: ConclusionTransaction, taskId: string,
  said: { text: string; question: string | null; told?: boolean }): Promise<boolean> {
  const row = (await transaction.select().from(reviewAdvices).where(asked(taskId))).at(-1);
  if (!row?.question || (said.question !== null && said.question !== adviceQuestionText(row.question))) return false;
  const at = now();
  await transaction.update(reviewAdvices).set({
    status: "decided", decidedBy: "user", decidedAt: at, ...decisionIn(row.question, said.text), briefPending: true, handedAt: said.told ? at : null,
  }).where(eq(reviewAdvices.id, row.id));
  return true;
}

/** 执行者还没听到，用户就把那句话从待发送里撤回了：题还回去等他重新选。 */
export async function reopenAdviceDecision(transaction: ConclusionTransaction, taskId: string, withdrawn: string): Promise<boolean> {
  const reopened = await transaction.update(reviewAdvices)
    .set({ status: "awaiting_user", decidedBy: null, decidedAt: null, chosen: null, userReply: null, briefPending: false })
    .where(and(eq(reviewAdvices.taskId, taskId), eq(reviewAdvices.status, "decided"), eq(reviewAdvices.decidedBy, "user"),
      ne(reviewAdvices.trigger, "dispute"), eq(reviewAdvices.briefPending, true), isNull(reviewAdvices.handedAt),
      eq(reviewAdvices.userReply, spoken(withdrawn))))
    .returning({ id: reviewAdvices.id });
  return reopened.length > 0;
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
