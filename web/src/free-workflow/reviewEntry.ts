import type { FreeWorkflowState, Task } from "@navi/shared";
import { askingAdvice } from "./adviceModel.ts";
import { freeReviewView, reviewLocked, type FreeReviewView } from "./freeReviewCopy.ts";

// 「派审查」「按意见修复」这两颗键：有没有、叫什么、按不按得动。回复框那一行照它画；手机端（ios/Core/ReviewEntry.swift）
// 用同一套判据，npm run test:ios 拿这里算的答案去对。

/** 这条任务有没有这套审查。 */
export function reviewsHere(task: Pick<Task, "workflowMode" | "mode" | "parentId" | "reviewOf">): boolean {
  return task.workflowMode === "free" && task.mode === "single" && !task.parentId && !task.reviewOf;
}

/** 那张对话框叫什么：任务后面还会再动就是预约，约过了再打开是调整。 */
export function reviewDialogTitle(view: Pick<FreeReviewView, "reservationMode" | "reservationArmed">): string {
  return view.reservationMode ? (view.reservationArmed ? "调整预约审查" : "预约审查") : "派审查";
}

/** 审查中带上「第几轮 / 最多几轮」：点它改的正是后面那个数。 */
export function reviewButtonLabel(view: FreeReviewView): string {
  if (view.reviewing) return `审查中 ${view.reviewing.currentRound}/${view.reviewing.retryLimit + 1}`;
  if (view.reservationMode) return view.reservationArmed ? "已预约复审" : "预约复审";
  if (view.stale) return "审查新改动";
  if (view.latestRun) return view.stoppedRun ? "直接再审" : "再审";
  return "派审查";
}

/**
 * 「按意见修复」：null = 不摆。等裁定的、已经定了不在这里改的那一轮没有它（同审议格的结论行）；顾问的题摆着时，改不改就是题里的
 * 选项。意见只在结论**可证明仍然新鲜**时才是「当前待办」：stale（代码变过）和 unknown（缺锚点/工作区不可读）都不给，
 * 后端同样只在能核对时放行。
 */
export function repairOffer(
  state: FreeWorkflowState | null | undefined, task: Task, view = freeReviewView(state, task),
): { enabled: boolean } | null {
  if (!view.stoppedRun || askingAdvice(state?.advices) || view.disputedRound || view.waivedRound) return null;
  if (view.taskBusy || view.freshness !== "fresh") return null;
  return { enabled: task.status !== "backlog" && !reviewLocked(task) && !view.waiting };
}
