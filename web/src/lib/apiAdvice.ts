// 顾问（shared/src/review-advice.ts）：谁来当、请一次、选一个、推翻。从 `api.ts` 的清单里拎出来（那份顶着单文件
// 700 行上限）；调用点仍然只写 `api.requestAdvice(...)`。
import type { FreeReviewDisputeResolution } from "@navi/shared";
import type { ReviewAdvisorSetting } from "@navi/shared/review-advice";
import type { FreeWorkflowApiState } from "./api.ts";
import { id, json, request } from "./apiClient.ts";

export type ReviewAdvisorInput = Pick<ReviewAdvisorSetting, "agentType" | "executorId" | "model" | "reasoningEffort">;

const adviceUrl = (taskId: string, adviceId: string) => `/tasks/${id(taskId)}/free-workflow/advice/${id(adviceId)}`;

export const adviceApi = {
  reviewAdvisor: (): Promise<{ advisor: ReviewAdvisorSetting | null }> => request("/review-advisor"),
  saveReviewAdvisor: (input: ReviewAdvisorInput): Promise<{ advisor: ReviewAdvisorSetting | null }> =>
    request("/review-advisor", json("PUT", input)),
  clearReviewAdvisor: (): Promise<{ advisor: null }> => request("/review-advisor", { method: "DELETE" }),
  /** 手动请顾问看这条任务的方向。 */
  requestAdvice: (taskId: string, note: string | null): Promise<{ adviceId: string; state: FreeWorkflowApiState }> =>
    request(`/tasks/${id(taskId)}/free-workflow/advice`, json("POST", { note })),
  /**
   * 答顾问摆的那道题：选第几个（从 1 起），或者 `choice` 为 null、按 `note` 写的来。认的是点名的这一次，任务上换了
   * 别的问题也答不过去。看驳回的那一种回的是裁定的结果（带 `repairError`），其余的等于答了
   * 任务上那道提问。题已经不在等选了：409，`body.stale`。
   */
  chooseAdvice: (taskId: string, adviceId: string, choice: number | null, note: string | null): Promise<{ repairError?: string | null }> =>
    request(`${adviceUrl(taskId, adviceId)}/choose`, json("POST", { choice, note })),
  /** 推翻顾问定的那个结论：看驳回的给改成哪一档，其余的给一句你希望怎么做。 */
  overturnAdvice: (taskId: string, adviceId: string, input: { note: string | null; resolution?: FreeReviewDisputeResolution }): Promise<FreeWorkflowApiState> =>
    request(`${adviceUrl(taskId, adviceId)}/overturn`, json("POST", input)),
};
