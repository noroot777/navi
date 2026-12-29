// 顾问交卷之后：谁来定，以及接下来那一笔怎么办。
//
// 判据是「选哪个，用户用起来有没有区别」（shared `adviceDecider`）：
//  · 没区别 → 顾问定，直接往下走：熔断的发修复，看驳回的记裁定，手动请的派给执行者；用户事后可以推翻。
//  · 有区别、需求该调整、超出范围 → 把选择题摆给用户，停下来等。
//  · 判断不了 → 照没有顾问时的流程走。
import { eq } from "drizzle-orm";
import { REVIEW_ADVICE_CONCLUSION_LABELS, adviceChoiceText, adviceDecider, adviceQuestionText, type ReviewAdviceConclusion } from "@navi/shared/review-advice";
import type { FreeReviewDisputeResolution } from "@navi/shared";
import { bus } from "../bus.js";
import { db } from "../db/index.js";
import { freeReviewRuns, tasks } from "../db/schema.js";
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

/** 办掉收尾时记下的那一笔；没有欠着的就只把期间排着的话放出去。 */
export async function deliverOwed(row: AdviceRow): Promise<void> {
  if (row.resumeEpoch === null) {
    const { flushPendingWhenTurnIdle } = await import("../pending-messages.js");
    flushPendingWhenTurnIdle(row.taskId);
    return;
  }
  try {
    if (row.status === "awaiting_user") await askUser(row);
    else if (row.trigger === "dispute") whenTurnIdle(row.taskId, () => { void applyAdvisorRuling(row); });
    else await dispatchWork(row);
  } catch (error) {
    await dropOwed(row, error instanceof Error ? error.message : String(error));
  }
}

/** 选择题摆到任务上：看驳回的走裁定（选项各自对应一档裁定），其余的就是一道普通提问，答了执行者接着干。 */
async function askUser(row: AdviceRow): Promise<void> {
  if (row.trigger !== "dispute") {
    const question = row.question!;
    await setTaskQuestion({
      taskId: row.taskId, waitOrigin: "ordinary", question: adviceQuestionText(question), options: question.choices.map(adviceChoiceText),
    });
  }
  await takeOwed(row);
  bus.publish({ type: "task.review", taskId: row.taskId });
}

/** 发修复（熔断那种）或直接派给执行者（手动请的）。任务在这之间换了方向、归档或验收了，就不发。 */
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
  if (row.trigger === "manual") {
    await patchAdvice(row, { handedAt: now() });
    return { text: adviceWorkPrompt(row) };
  }
  const run = (await db.select().from(freeReviewRuns).where(eq(freeReviewRuns.id, row.runId!))).at(0);
  if (!run) throw new Error("那一轮审查记录已经不在了");
  const { freeRepairPrompt } = await import("../free-review-prompts.js");
  return { text: await freeRepairPrompt(row.taskId, { ...run, currentRound: row.round! }), recurrenceRound: { runId: run.id, round: row.round! } };
}

/** 接下来那一笔没办成：不再挂着，留一句原因和还能怎么走。 */
async function dropOwed(row: AdviceRow, reason: string): Promise<void> {
  if (!await takeOwed(row)) return;
  await noteAdvice(row, "alert", `顾问看完之后，${row.trigger === "manual" ? "没能把它的判断交给执行者" : "修复没能自动开始"}：${reason}。`
    + (row.trigger === "manual" ? "判断留在记录里，可以自己告诉执行者。" : "要接着改就点「按意见修复」。"));
  bus.publish({ type: "task.review", taskId: row.taskId });
  const { flushPendingWhenTurnIdle } = await import("../pending-messages.js");
  flushPendingWhenTurnIdle(row.taskId);
}

/** 顾问定下来的那一档裁定：审查意见不成立就不用改了，其余是让执行者照意见改。 */
export const advisorResolution = (conclusion: string | null): FreeReviewDisputeResolution =>
  conclusion === "unfounded" ? "withdrawn" : "upheld";

async function applyAdvisorRuling(row: AdviceRow): Promise<void> {
  try {
    const { resolveFreeReviewDispute } = await import("../free-review-dispute.js");
    await resolveFreeReviewDispute(row.taskId, advisorResolution(row.conclusion), null, { runId: row.runId!, round: row.round! },
      { reviewAgain: row.repairAfter });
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
