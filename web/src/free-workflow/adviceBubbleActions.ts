import type { Task } from "@navi/shared";
import type { ReviewAdvice } from "@navi/shared/review-advice";
import type { FreeWorkflowApiState } from "../lib/api.ts";
import type { AdviceBubbleActions } from "../task-detail/AdviceBubble.tsx";
import { openAdviceOverturn, openAdviceRequest } from "./adviceDockStore.ts";
import { canAskAgain, carriedNote, overturnAction } from "./adviceModel.ts";

/** 任务页上那颗顾问气泡此刻给哪几颗键：按了都是把回复框借过去（AdviceDock.tsx）。 */
export function adviceBubbleActions(task: Task, state: FreeWorkflowApiState | null): (advice: ReviewAdvice) => AdviceBubbleActions {
  return (advice) => {
    const overturn = overturnAction(advice, state?.reviews, task);
    return {
      overturn: overturn && { blocked: overturn.blocked, run: () => openAdviceOverturn(task.id, advice.id) },
      again: canAskAgain(advice, state?.advices, task, state) ? () => openAdviceRequest(task.id, carriedNote(state?.advices)) : null,
    };
  };
}
