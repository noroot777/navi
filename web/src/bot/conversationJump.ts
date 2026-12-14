import type { ConversationItem } from "../task-detail/conversationModel.ts";
import { recordId } from "../task-detail/conversationIdentity.ts";
import { flashJumpTarget } from "../components/ConversationInputRail.tsx";

// 从记忆、搜索结果点回对话里那一句：先按记录号找那颗气泡，找不到（老记录没有号、搜索只给时刻）就找那一刻
// 之前最近的一句输入 —— Bot 那段回答就紧跟在它下面。

export type ConversationSpot = { sessionId?: string; seq?: number | null; at?: string | null };

const anchor = (id: string) => document.querySelector<HTMLElement>(`[data-conversation-input="${CSS.escape(id)}"]`);

export function jumpToConversation(spot: ConversationSpot, items: readonly ConversationItem[]): boolean {
  let target = spot.sessionId && spot.seq != null ? anchor(recordId(spot.sessionId, spot.seq)) : null;
  if (!target && spot.at) {
    // 一回合的起点比那一句的落盘时刻早一点点，放宽两秒。
    const until = Date.parse(spot.at) + 2000;
    const input = items.filter((item) => item.kind === "user" && item.at && Date.parse(item.at) <= until).at(-1);
    target = input ? anchor(input.id) : null;
  }
  if (!target) return false;
  target.scrollIntoView({ block: "center", behavior: "smooth" });
  flashJumpTarget(target);
  return true;
}
