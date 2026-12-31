// 每条会话此刻正在生成的那一步（shared events.ts 的 drafting）。它只直播、不落盘，靠轮询看会话的手机端
// 没有直播可收，只能从这里问。跟网页同一个口径：后面来了别的事件就不再是「正在生成」（上下文水位不算）。
import type { AgentEvent, DraftingEvent } from "@navi/shared";

const drafting = new Map<string, DraftingEvent>();

export function trackDrafting(sessionId: string, event: AgentEvent): void {
  if (event.kind === "drafting") drafting.set(sessionId, event);
  else if (event.kind !== "context" && event.kind !== "contextBreakdown") drafting.delete(sessionId);
}

export const sessionDrafting = (sessionId: string): DraftingEvent | null => drafting.get(sessionId) ?? null;

/** 事件流断了：不会再有下一条来顶掉它。 */
export function clearDrafting(sessionId: string): void {
  drafting.delete(sessionId);
}
