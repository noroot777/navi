import type { ConversationItem } from "../task-detail/conversationModel.ts";
import { recordId } from "@navi/shared/conversation/conversationIdentity";
import { requestMessageReveal } from "../search/messageReveal.ts";

// 从记忆、搜索结果点回对话里那一句。只按身份认，不按时刻猜（挨得近的两句分不开）：
//   ① 有记录号：就是那一颗气泡；
//   ② 只知道是哪一回合（老记录没有号、点的是 Bot 的回复）：那一回合回复之前、同一条会话里最近的那句输入 —— 中间
//      隔着别的回合的回复就不算，宁可说找不到也不落错。
// 落地走会话的「落到那一句」通道（search/messageReveal.ts）：它会让贴底逻辑别再跟随，跳过去读着读着不会被新回复拽回底部。

export type ConversationSpot = { sessionId: string; seq: number | null; turnStartedAt: string | null };

export function conversationJumpTarget(spot: ConversationSpot, items: readonly ConversationItem[]): string | null {
  if (spot.seq !== null) {
    const id = recordId(spot.sessionId, spot.seq);
    if (items.some((item) => item.id === id)) return id;
  }
  if (!spot.turnStartedAt) return null;
  const reply = items.findIndex((item) => item.kind === "agent" && item.sessionId === spot.sessionId && item.turnStartedAt === spot.turnStartedAt);
  if (reply < 0) return null;
  for (let index = reply - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.kind === "user" && item.sessionId === spot.sessionId) return item.id;
    if (item.kind === "agent" && item.sessionId === spot.sessionId && item.turnStartedAt !== spot.turnStartedAt) return null;
  }
  return null;
}

/** 认得出就挂一张「落到那一句」的待办，返回 true；认不出返回 false（调用方照实说）。 */
export function jumpToConversation(taskId: string, spot: ConversationSpot, items: readonly ConversationItem[]): boolean {
  const inputId = conversationJumpTarget(spot, items);
  if (!inputId) return false;
  requestMessageReveal({ taskId, inputId, sessionId: spot.sessionId, index: null, at: "", text: "", truncated: false });
  return true;
}
