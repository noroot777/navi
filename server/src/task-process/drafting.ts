// 每条会话此刻正在生成的那一步（shared events.ts 的 drafting）。它只直播、不落盘，靠轮询看会话的手机端
// 没有直播可收，只能从这里问。跟网页同一个口径：后面来了别的事件就不再是「正在生成」（上下文水位不算）。
// 谁写的谁才撤得掉、过了那一回合就不算：一条会话会换一台接着写，旧那台还会迟到几笔（同 session-waiting.ts 的持有者）。
import type { AgentEvent, DraftingEvent } from "@navi/shared";
import type { WaitingOwner } from "../session-waiting.js";

const drafting = new Map<string, { owner: WaitingOwner; turnStartedAt: string | null; event: DraftingEvent }>();

export function trackDrafting(sessionId: string, owner: WaitingOwner, turnStartedAt: string | null, event: AgentEvent): void {
  if (event.kind === "drafting") drafting.set(sessionId, { owner, turnStartedAt, event });
  else if (event.kind !== "context" && event.kind !== "contextBreakdown") clearDrafting(sessionId, owner);
}

export function sessionDrafting(sessionId: string, turnStartedAt: string | null): DraftingEvent | null {
  const held = drafting.get(sessionId);
  return !held || (turnStartedAt && held.turnStartedAt !== turnStartedAt) ? null : held.event;
}

/** 事件流断了：不会再有下一条来顶掉它。 */
export function clearDrafting(sessionId: string, owner: WaitingOwner): void {
  if (drafting.get(sessionId)?.owner === owner) drafting.delete(sessionId);
}
