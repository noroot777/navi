import { useEffect, useReducer } from "react";
import type { FreeReviewDisputeResolution } from "@navi/shared";
import { focusReplyInput } from "../task-detail/replyQuote.ts";

/**
 * 回复框借给顾问那几件事时的草稿：从它摆的选项里选一个、推翻它替你定的、请它看一次方向。
 *
 * 跟裁定那一行（disputeRulingStore）同一个理由存在模块里、按任务记：开它的人在会话气泡和「更多」里，跟回复框不在
 * 同一棵子树上；草稿连同它说的是**哪一次**一起存，提交只认那一次，任务上换了一道题不会落到新的那道上。跟平常回复
 * 的草稿是两份。
 */
export type AdviceDraft =
  /** `pick`：第几个（从 1 起）/ 自己写；null = 还没选，框照常发普通消息。 */
  | { kind: "choose"; adviceId: string; pick: number | "own" | null; note: string }
  | { kind: "overturn"; adviceId: string; resolution: FreeReviewDisputeResolution | null; note: string }
  | { kind: "request"; note: string };

const drafts = new Map<string, AdviceDraft>();
/** 上一次没交成的原因，说的是哪一件（`of`：哪一次顾问，或者手动请）。跟草稿一样按任务记，切到别的任务不会带过去。 */
export type AdviceFailure = { of: string; text: string };
const failures = new Map<string, AdviceFailure>();
/** 正在交的那几个任务：交出去到回来之间草稿不收写入。 */
const submitting = new Set<string>();
const listeners = new Map<string, Set<() => void>>();

function emit(taskId: string) {
  for (const listener of listeners.get(taskId) ?? []) listener();
}

export function setAdviceDraft(taskId: string, draft: AdviceDraft | null) {
  if (submitting.has(taskId)) return;
  if (!draft) failures.delete(taskId);
  write(taskId, draft);
}

function write(taskId: string, draft: AdviceDraft | null) {
  if (draft) drafts.set(taskId, draft);
  else drafts.delete(taskId);
  emit(taskId);
}

/** 交一次：同一个任务已经在交就不再交。`run` 交回 null = 成了，草稿清掉；交回没成的原因就记下它，草稿原样留着。 */
export async function submitAdviceDraft(taskId: string, of: string, run: () => Promise<string | null>): Promise<void> {
  if (submitting.has(taskId)) return;
  submitting.add(taskId);
  failures.delete(taskId);
  emit(taskId);
  let done = false;
  try {
    const reason = await run();
    done = reason === null;
    if (reason !== null) failures.set(taskId, { of, text: reason });
  } finally {
    submitting.delete(taskId);
    if (done) write(taskId, null);
    else emit(taskId);
  }
}

export function useAdviceDraft(taskId: string): { draft: AdviceDraft | null; submitting: boolean; failure: AdviceFailure | null } {
  const [, rerender] = useReducer((value: number) => value + 1, 0);
  useEffect(() => {
    const set = listeners.get(taskId) ?? new Set();
    set.add(rerender);
    listeners.set(taskId, set);
    return () => {
      set.delete(rerender);
      if (!set.size) listeners.delete(taskId);
    };
  }, [taskId]);
  return { draft: drafts.get(taskId) ?? null, submitting: submitting.has(taskId), failure: failures.get(taskId) ?? null };
}

/** 会话气泡上的「推翻」：框顶换成改成什么，光标落进框里。 */
export function openAdviceOverturn(taskId: string, adviceId: string) {
  setAdviceDraft(taskId, { kind: "overturn", adviceId, resolution: null, note: "" });
  focusReplyInput(taskId);
}

/** 「请顾问看方向」「再请一次」。`note` = 接着上一次问时，那次写的话先填上，能改（adviceModel.ts `carriedNote`）。 */
export function openAdviceRequest(taskId: string, note: string) {
  setAdviceDraft(taskId, { kind: "request", note });
  focusReplyInput(taskId);
}
