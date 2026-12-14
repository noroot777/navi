import { createContext, type ReactNode } from "react";
import type { BotView } from "@navi/shared/bot";
import type { ConversationItem } from "../task-detail/conversationModel.ts";

// Bot 的对话借任务页那一套会话流画（ConversationFeed），这几处换成 Bot 的样子（docs/bots.md §7）：
// 说话的是 Bot（头像、名字），回合尾那一行淡字「记住了 N 条」，系统代写的两种输入（任务回报、定时）。
// 不在 Bot 对话里时没有它，会话流照旧。

export type BotFeed = {
  bot: Pick<BotView, "name" | "avatar">;
  /** 这一回合回复下面那一行（记住 / 改了几条记忆）；没有就 null。 */
  afterTurn: (item: Extract<ConversationItem, { kind: "agent" }>) => ReactNode;
  /** 系统代写的那几句怎么画；null = 照普通会话的画法。 */
  input: (item: Extract<ConversationItem, { kind: "user" }>) => ReactNode;
};

export const BotFeedContext = createContext<BotFeed | null>(null);
