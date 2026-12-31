// 顾问交卷之后：谁来定，以及接下来那一笔怎么办。
//
// 判据是「选哪个，用户用起来有没有区别」（shared `adviceDecider`）：
//  · 没区别 → 顾问定，直接往下走：熔断的发修复，看驳回的记裁定，手动请的派给执行者；用户事后可以推翻。
//  · 有区别、需求该调整、超出范围 → 把选择题摆给用户，停下来等。
//  · 判断不了 → 照没有顾问时的流程走。
import { and, eq, isNull } from "drizzle-orm";
import { REVIEW_ADVICE_CONCLUSION_LABELS, adviceChoiceText, adviceDecider, adviceQuestionText, type ReviewAdviceConclusion } from "@navi/shared/review-advice";
import type { FreeReviewDisputeResolution } from "@navi/shared";
import { bus } from "../bus.js";
import { db } from "../db/index.js";
import { freeReviewRounds, freeReviewRuns, reviewAdvices, tasks } from "../db/schema.js";
import { continueWhenIdle, whenTurnIdle } from "../runs.js";
import { setTaskQuestion } from "../task-question.js";
import { now } from "../util.js";
import { closeAdvice } from "./run.js";
import { adviceWorkPrompt } from "./prompts.js";
import { adviceById, askForRuling, epochOf, noteAdvice, patchAdvice, takeOwed, type AdviceRow } from "./store.js";

const settledStage = (stage: string | null) => stage === "accepted" || stage === "merged";

async function openTask(taskId: string) {
  const task = (await db.select().from(tasks).where(eq(tasks.id, taskId))).at(0);
  return task && !task.archived && !settledStage(task.stage) ? task : null;
}

/** 顾问交了卷、回合也收完了：定去向，记下接下来那一笔，然后办掉。 */
export async function concludeAdvice(row: AdviceRow): Promise<void> {
  const said = row.submission!;
  const conclusion = row.conclusion as ReviewAdviceConclusion;
  const by = adviceDecider({ conclusion, userImpact: said.userImpact });
  const at = now();
  const epoch = await epochOf(row.taskId);
  const owed = by === "user" ? true
    : row.trigger === "dispute" ? by === "advisor"
      : row.trigger === "manual" ? by === "advisor" && !!(await openTask(row.taskId))
        : row.repairAfter;
  const closed = await closeAdvice(row, {
    status: by === "user" ? "awaiting_user" : "decided", finishedAt: at, resumeEpoch: owed ? epoch : null,
    ...(by === "user" ? {} : { decidedBy: by, decidedAt: at }),
  });
  if (!closed) return;
  const verdict = `顾问（${row.agentType}）的判断：${REVIEW_ADVICE_CONCLUSION_LABELS[conclusion]}。${said.summary}`;
  if (by === "advisor") {
    const then = row.trigger === "dispute" ? ""
      : row.trigger === "manual" ? owed ? "已经交给执行者去改。" : "任务已经验收或归档，没有派出去。"
        : row.repairAfter ? "随修复一起交给执行者，由它表态后接着改。" : "点「按意见修复」时会一起交给执行者。";
    await noteAdvice(row, "alert", `${verdict}\n${then}选哪种做法你用起来没有区别，所以没有拿来问你；不同意可以推翻。`);
  } else if (row.trigger === "dispute") {
    const choices = row.question?.choices.map((choice, index) => `\n${index + 1}. ${adviceChoiceText(choice)}`).join("") ?? "";
    await askForRuling(row, by === "user" ? `${verdict}\n${adviceQuestionText(row.question!)}${choices}` : verdict);
  } else {
    await noteAdvice(row, "alert", by === "user" ? `${verdict}\n选哪个用起来不一样，所以由你来定。`
      : `${verdict}${row.repairAfter ? "\n照报告继续修。" : ""}`);
  }
  await deliverOwed(closed);
}

/**
 * 办掉收尾时记下的那一笔；没有欠着的就只把期间排着的话放出去。重启后照同一笔再办一次也只办成一份：摆题和认领同一笔
 * 落库，裁定看库里裁过没有，发修复要等任务起了新的一轮（方向世代变了）那一笔才算办完。
 */
export async function deliverOwed(row: AdviceRow, attempt = 0): Promise<void> {
  if (row.resumeEpoch === null) {
    const { flushPendingWhenTurnIdle } = await import("../pending-messages.js");
    flushPendingWhenTurnIdle(row.taskId);
    return;
  }
  if (row.status === "awaiting_user") {
    // 题没摆出去就还欠着：期间任务照旧归这条支线，不许按报告开修。不丢，隔一会儿再摆；服务重启也会补（run.ts）。
    try { await askUser(row); } catch (error) {
      console.error(`[navi] 顾问的选择题没摆出去，稍后再试 task=${row.taskId}:`, error);
      setTimeout(() => { void retryAsk(row.id, attempt + 1); }, Math.min(60_000, 1_000 * 2 ** attempt)).unref();
    }
    return;
  }
  try {
    if (row.trigger === "dispute") whenTurnIdle(row.taskId, () => { void applyAdvisorRuling(row); });
    else await dispatchWork(row);
  } catch (error) {
    await dropOwed(row, error instanceof Error ? error.message : String(error));
  }
}

async function retryAsk(adviceId: string, attempt: number): Promise<void> {
  const row = await adviceById(adviceId).catch(() => undefined);
  if (row === undefined) setTimeout(() => { void retryAsk(adviceId, attempt + 1); }, 60_000).unref();
  else if (row?.status === "awaiting_user" && row.resumeEpoch !== null) await deliverOwed(row, attempt);
}

/** 选择题摆到任务上：看驳回的走裁定（选项各自对应一档裁定），其余的就是一道普通提问，答了执行者接着干。 */
async function askUser(row: AdviceRow): Promise<void> {
  const owed = and(eq(reviewAdvices.id, row.id), eq(reviewAdvices.status, "awaiting_user"), eq(reviewAdvices.resumeEpoch, row.resumeEpoch!));
  if (row.trigger === "dispute") {
    if (await epochOf(row.taskId) === row.resumeEpoch) await takeOwed(row);
    else await db.update(reviewAdvices).set({ status: "superseded", resumeEpoch: null, endedNote: "还没摆给你选，任务已经换了方向" }).where(owed);
  } else {
    const question = row.question!;
    // 排了一阵才摆得出去的，任务可能已经换了方向、或者有了别的问题：判在写题那一条更新里，不拿先前读到的去盖。
    const asked = await setTaskQuestion({
      taskId: row.taskId, waitOrigin: "ordinary", question: adviceQuestionText(question), options: question.choices.map(adviceChoiceText),
      when: and(isNull(tasks.question), eq(tasks.directionEpoch, row.resumeEpoch!)),
      within: async (transaction) => {
        const task = (await transaction.select().from(tasks).where(eq(tasks.id, row.taskId))).at(0)!;
        const taken = await transaction.update(reviewAdvices)
          .set({ resumeEpoch: null, askedOccupancy: task.waitOwnership!.question!.occupancy, askedAt: now() }).where(owed).returning({ id: reviewAdvices.id });
        if (!taken.length) throw new Error("这道题已经摆出去或收掉了");
      },
    });
    if (!asked) await db.update(reviewAdvices).set({ status: "superseded", resumeEpoch: null, endedNote: "还没摆给你选，任务已经换了方向或有了别的问题" }).where(owed);
  }
  bus.publish({ type: "task.review", taskId: row.taskId });
}

/** 发修复（熔断的、看驳回裁成接着改的）或直接派给执行者（手动请的）。任务在这之间换了方向、归档或验收了，就不发。 */
async function dispatchWork(row: AdviceRow): Promise<void> {
  const { text, recurrenceRound } = await workOf(row);
  continueWhenIdle(row.taskId, text, { byBackend: true, ...(recurrenceRound ? { recurrenceRound } : {}) },
    (message) => dropOwed(row, message), undefined, async () => {
      const [fresh, epoch, task] = await Promise.all([adviceById(row.id), epochOf(row.taskId), openTask(row.taskId)]);
      if (!task) return "任务已经验收或归档";
      return fresh?.resumeEpoch != null && fresh.resumeEpoch === epoch ? null : "任务已经换了方向";
    });
}

async function workOf(row: AdviceRow): Promise<{ text: string; recurrenceRound?: { runId: string; round: number } }> {
  if (row.trigger === "manual") return { text: adviceWorkPrompt(row) };
  if (row.trigger === "dispute") {
    const { ruledRepairMessage } = await import("../free-review-manual-repair.js");
    const message = await ruledRepairMessage(row.taskId, { runId: row.runId!, round: row.round! });
    if (typeof message === "string") throw new Error(message.includes("再派一轮审查") ? message : `${message}；请再派一轮审查`);
    return { text: message.text, recurrenceRound: message.round };
  }
  const run = (await db.select().from(freeReviewRuns).where(eq(freeReviewRuns.id, row.runId!))).at(0);
  if (!run) throw new Error("那一轮审查记录已经不在了");
  const { freeRepairPrompt } = await import("../free-review-prompts.js");
  return { text: await freeRepairPrompt(row.taskId, { ...run, currentRound: row.round! }), recurrenceRound: { runId: run.id, round: row.round! } };
}

/** 接下来那一笔没办成：不再挂着，留一句原因和还能怎么走。 */
export async function dropOwed(row: AdviceRow, reason: string): Promise<void> {
  if (!await takeOwed(row)) return;
  await noteAdvice(row, "alert", `顾问看完之后，${row.trigger === "manual" ? "没能把它的判断交给执行者" : "修复没能自动开始"}：${reason}。`
    + (row.trigger === "manual" ? "判断留在记录里，可以自己告诉执行者。" : reason.includes("再派一轮审查") ? "" : "要接着改就点「按意见修复」。"));
  bus.publish({ type: "task.review", taskId: row.taskId });
  const { flushPendingWhenTurnIdle } = await import("../pending-messages.js");
  flushPendingWhenTurnIdle(row.taskId);
}

/** 顾问定下来的那一档裁定：审查意见不成立就不用改了，其余是让执行者照意见改。 */
export const advisorResolution = (conclusion: string | null): FreeReviewDisputeResolution =>
  conclusion === "unfounded" ? "withdrawn" : "upheld";

async function applyAdvisorRuling(row: AdviceRow): Promise<void> {
  const target = { runId: row.runId!, round: row.round! };
  try {
    const { followRuling, resolveFreeReviewDispute } = await import("../free-review-dispute.js");
    const round = (await db.select().from(freeReviewRounds)
      .where(and(eq(freeReviewRounds.runId, target.runId), eq(freeReviewRounds.round, target.round)))).at(0);
    const ruled = round?.disputeRuledBy === "advisor" ? round.disputeResolution as FreeReviewDisputeResolution | null : null;
    // 上一次裁定已经落了库、后面没来得及办（服务断在中间）：不重裁，只把剩下的补完。
    if (ruled) await followRuling(row.taskId, ruled);
    else await resolveFreeReviewDispute(row.taskId, advisorResolution(row.conclusion), null, target, { adviceId: row.id, reviewAgain: row.repairAfter, epoch: row.resumeEpoch! });
    if ((ruled ?? advisorResolution(row.conclusion)) === "upheld") {
      try { await dispatchWork(row); } catch (error) { await dropOwed(row, error instanceof Error ? error.message : String(error)); }
      return;
    }
    await takeOwed(row);
  } catch (error) {
    console.error(`[navi] 顾问的裁定没落下 task=${row.taskId}:`, error);
    if (!await takeOwed(row)) return;
    await patchAdvice(row, { decidedBy: null });
    await askForRuling(row, `顾问的判断没能生效：${error instanceof Error ? error.message : String(error)}。`);
  }
  const { flushPendingWhenTurnIdle } = await import("../pending-messages.js");
  flushPendingWhenTurnIdle(row.taskId);
}
