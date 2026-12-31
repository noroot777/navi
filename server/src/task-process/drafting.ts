// 每条会话此刻正在生成的那一步（shared events.ts 的 drafting）。它只直播、不落盘，靠轮询看会话的手机端
// 没有直播可收，只能从这里问。跟网页同一个口径：后面来了别的事件就不再是「正在生成」（上下文水位不算）。
// 一条会话会换一台接着写，旧那台还会迟到几笔，跟新的在同一回合里：谁在写由接手的那一刻说了算
// （claimDrafting），收到一笔不算认领，别的都不理。
import type { AgentEvent, DraftingEvent } from "@navi/shared";
import type { WaitingOwner } from "../session-waiting.js";

const drafting = new Map<string, { owner: WaitingOwner; turnStartedAt: string | null; event: DraftingEvent | null }>();

/** 从此刻起，这条会话由 `owner` 写。 */
export function claimDrafting(sessionId: string, owner: WaitingOwner, turnStartedAt: string | null): void {
  drafting.set(sessionId, { owner, turnStartedAt, event: null });
}

export function trackDrafting(sessionId: string, owner: WaitingOwner, event: AgentEvent): void {
  const held = drafting.get(sessionId);
  if (held?.owner !== owner || event.kind === "context" || event.kind === "contextBreakdown") return;
  held.event = event.kind === "drafting" ? event : null;
}

export function sessionDrafting(sessionId: string, turnStartedAt: string | null): DraftingEvent | null {
  const held = drafting.get(sessionId);
  return !held || (turnStartedAt && held.turnStartedAt !== turnStartedAt) ? null : held.event;
}

/** 事件流断了：不会再有下一条来顶掉它。 */
export function clearDrafting(sessionId: string, owner: WaitingOwner): void {
  if (drafting.get(sessionId)?.owner === owner) drafting.delete(sessionId);
}
