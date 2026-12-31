// 顾问记录的读取侧：会话里那颗气泡、左侧抽屉里的全文、审议格那一条、回复框里的推翻和再请，几处共用的判据和字。
// 记录和类型在 shared/src/review-advice.ts，谁来定、什么时候问在 server/src/advice/。
import { ANSWER_PREFIX, type FreeReviewDisputeResolution, type FreeReviewRun, type TaskListItem } from "@navi/shared";
import {
  REVIEW_ADVICE_CONCLUSION_LABELS, REVIEW_ADVICE_STANCE_LABELS, type ReviewAdvice,
} from "@navi/shared/review-advice";
import type { FreeWorkflowApiState } from "../lib/api.ts";
import { RESOLUTIONS } from "./disputeCopy.ts";
import { reviewLocked } from "./freeReviewCopy.ts";

/** `void` = 没定就作废了（任务换了问题、换了方向）。 */
export type AdviceState = "live" | "awaiting" | "failed" | "void" | "settled";

export function adviceState(advice: Pick<ReviewAdvice, "status">): AdviceState {
  switch (advice.status) {
    case "running": return "live";
    case "awaiting_user": return "awaiting";
    case "failed":
    case "stopped": return "failed";
    case "superseded": return "void";
    default: return "settled";
  }
}

/**
 * 气泡里那一句；是谁说的由旁边那个「顾问」标记写（AdviceMark），这里不重复。`said` = 顾问刚说完的那一句（还在看的时候原地换字）；有了结论写结论和它写给用户的那一句；
 * 没问成的如实写为什么。
 */
export function adviceBubbleText(advice: ReviewAdvice, said: string | null = null): { lead: string; text: string } {
  const state = adviceState(advice);
  if (state === "live") return { lead: "正在看", text: said ?? (advice.trigger === "dispute" ? "执行者说得对不对" : "方向对不对") };
  if (state === "failed") return { lead: "没有给出判断", text: advice.endedNote ?? "" };
  if (advice.conclusion && advice.submission) {
    return { lead: REVIEW_ADVICE_CONCLUSION_LABELS[advice.conclusion], text: advice.submission.summary };
  }
  // 顾问看过之后同一个问题又冒出来：没有再问它，直接摆给用户定；要定什么写在回复框顶上。
  if (advice.question) return { lead: "同一个问题又出现了", text: state === "awaiting" ? "这次由你来定" : "" };
  return { lead: "没看完", text: advice.endedNote ?? "" };
}

/** 已经给过结论或摆过题、没定就作废了：写明为什么不用再选。什么都没给出来就作废的，原因已经是气泡那一句。 */
export const adviceVoidText = (advice: ReviewAdvice): string | null =>
  adviceState(advice) === "void" && (advice.conclusion || advice.question) ? advice.endedNote ?? "不用再选了" : null;

/** 顾问替用户定下来的是什么；不是它定的（或者已经被推翻）就是 null。 */
export function adviceRuledText(advice: ReviewAdvice): string | null {
  if (advice.status !== "decided" || advice.decidedBy !== "advisor" || advice.overturned) return null;
  if (advice.trigger === "dispute") return RESOLUTIONS[advice.conclusion === "unfounded" ? "withdrawn" : "upheld"].button;
  return advice.conclusion === "incomplete" ? "把漏的地方一起补上" : "换个做法改";
}

/**
 * 用户自己定了什么，写在同一颗气泡里。看驳回的、和没有叫醒执行者的（`quiet`）才写：其余的那一下是答一道提问，会话里
 * 紧跟着就有那句答复。`quiet` 的那句会话里通常也有，有就不写（`adviceAnswerShown`）；早先的记录、没写进去的才靠这里。
 */
export function adviceUserPick(advice: ReviewAdvice): string | null {
  if ((advice.trigger !== "dispute" && !advice.quiet) || advice.decidedBy !== "user" || advice.overturned) return null;
  const choice = advice.chosen ? advice.question?.choices[advice.chosen - 1] : null;
  if (choice) return choice.label;
  return advice.resolution ? RESOLUTIONS[advice.resolution].button : null;
}

/**
 * 没有叫醒执行者的那一下，用户的答复是不是已经自己画在会话里了：画了，气泡里就不再写一遍。`said` = 会话里画着的
 * 每一句（正文里的，和正文里没有、从问答记录补进来的）。答复跟这条决定是一起记的：原话一字不差，时刻先记答复、后记决定。
 */
export const adviceAnswerShown = (advice: ReviewAdvice, said: readonly { text: string; at?: string }[]): boolean =>
  advice.quiet && !!advice.userReply && !!advice.decidedAt
  && said.some(({ text, at }) => !!at && at >= advice.createdAt && at <= advice.decidedAt! && text.startsWith(ANSWER_PREFIX)
    && text.slice(ANSWER_PREFIX.length).trim().slice(0, 4_000) === advice.userReply);

/** 推翻之后写什么：看驳回的写改成了哪一档；其余的那句话已经作为你的话发给执行者了，不再抄一遍。 */
export function adviceOverturnText(advice: ReviewAdvice): string | null {
  if (!advice.overturned) return null;
  return advice.trigger === "dispute" && advice.resolution ? `你推翻了，改成${RESOLUTIONS[advice.resolution].button}` : "你推翻了";
}

export const adviceStanceLead = (advice: ReviewAdvice): string | null =>
  advice.stance ? `执行者${REVIEW_ADVICE_STANCE_LABELS[advice.stance.kind]}` : null;

/** 顾问正在看，或它的题正等着摆出来：这时候裁定、派审、修复服务端都不收（ADVICE_BUSY）。 */
export const runningAdvice = (advices: readonly ReviewAdvice[] | null | undefined): ReviewAdvice | null =>
  advices?.find((advice) => advice.status === "running") ?? null;

/** 此刻等用户选的那一道。 */
export const askingAdvice = (advices: readonly ReviewAdvice[] | null | undefined): ReviewAdvice | null =>
  advices?.findLast((advice) => advice.status === "awaiting_user" && !!advice.question) ?? null;

type AdviceTask = Pick<TaskListItem, "status" | "stage" | "archived" | "handoff" | "mode" | "parentId" | "reviewOf" | "workflowMode" | "question" | "resumePrompt">;

const busy = (task: Pick<TaskListItem, "status">) => task.status === "running" || task.status === "queued";

/** 推翻一次看驳回的结论能改成哪几档：跟裁定那一行同一套，去掉顾问定的那一档。 */
export function overturnResolutions(advice: ReviewAdvice, reviews: readonly FreeReviewRun[] | null | undefined): FreeReviewDisputeResolution[] {
  const dispute = reviews?.find((run) => run.id === advice.runId)?.rounds.find((round) => round.round === advice.round)?.dispute;
  if (!dispute || dispute.ruledBy !== "advisor") return [];
  return (["upheld", "withdrawn", ...(dispute.deferReason ? ["deferred" as const] : [])] as const).filter((item) => item !== dispute.resolution);
}

/**
 * 「推翻」此刻给不给（null = 不给）、按不按得动。这个决定还作不作数由服务端判（`overturnable`）。
 * 看驳回的改判要等任务停下（服务端同样会拒）；其余的在跑时也收，那句话排着、这一轮完了送进去。
 */
export function overturnAction(
  advice: ReviewAdvice, reviews: readonly FreeReviewRun[] | null | undefined, task: AdviceTask,
): { blocked: string | null } | null {
  if (!advice.overturnable || reviewLocked(task)) return null;
  if (advice.trigger !== "dispute") return { blocked: null };
  if (!overturnResolutions(advice, reviews).length) return null;
  return { blocked: busy(task) ? "任务正在跑，这一轮结束后再改" : null };
}

/** 这条任务给不给「请顾问看方向」（服务端 adviceBlocker 里不会变的那几条）；此刻做不做得了看 `adviceRequestBlocker`。 */
export function adviceRequestable(task: AdviceTask): boolean {
  return task.workflowMode === "free" && task.mode === "single" && !task.parentId && !task.reviewOf
    && !task.archived && task.handoff?.direction !== "out" && task.status !== "backlog";
}

/** 此刻请不了的原因（服务端同样会拒）；null = 能请。还没设顾问不算：点了以后说清去哪儿设。 */
export function adviceRequestBlocker(task: AdviceTask, state: Pick<FreeWorkflowApiState, "advices" | "reviews" | "discussions"> | null): string | null {
  if (!state) return "还在读这条任务的状态，稍等一下";
  if (runningAdvice(state.advices)) return "顾问已经在看了";
  if (state.reviews.some((run) => run.target?.kind !== "accepted_merge" && run.status === "reviewing")) return "审查正在进行，审完再请顾问";
  if (state.reviews.some((run) => run.rounds.some((round) => round.dispute?.debates.at(-1)?.status === "running"))) return "双方正在辩论，说完再请顾问";
  if ((state.discussions ?? []).some((item) => item.status === "running" || item.status === "synthesizing")) return "正在讨论，说完再请顾问";
  if (busy(task)) return "任务正在跑，这一轮结束后再请顾问";
  if (task.question || task.resumePrompt) return "任务正等着答复或续跑，处理完再请顾问";
  return null;
}

/** 没问成、或者它判断不了：给不给「再请一次」。只给最近那一次。 */
export function canAskAgain(
  advice: ReviewAdvice, advices: readonly ReviewAdvice[] | null | undefined, task: AdviceTask,
  state: Parameters<typeof adviceRequestBlocker>[1],
): boolean {
  return adviceState(advice) === "failed" && advices?.at(-1)?.id === advice.id && !reviewLocked(task)
    && adviceRequestable(task) && !adviceRequestBlocker(task, state);
}

/** 再请时先填上的话：接着没问成的那一次问，就是那次写的；另起一次的是空的。 */
export const carriedNote = (advices: readonly ReviewAdvice[] | null | undefined): string =>
  advices?.findLast((advice) => advice.retryable)?.userNote ?? "";
