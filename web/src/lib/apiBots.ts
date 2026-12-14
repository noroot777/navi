// Bot 的端点（server/src/bot/routes.ts）。单独一份同 apiTaskMemos.ts：api.ts 已经顶到 700 行。
// 对话本身是 `taskId` 那条任务，发消息、读会话照旧走任务那套接口，这里只有 Bot 自己的设置。
import { id, json, request } from "./apiClient.ts";
import type { BotCreateInput, BotPatchInput, BotView } from "@navi/shared/bot";

export const botApi = {
  bots: (signal?: AbortSignal): Promise<BotView[]> => request("/bots", { signal }),
  bot: (botId: string): Promise<BotView> => request(`/bots/${id(botId)}`),
  createBot: (input: BotCreateInput): Promise<BotView> => request("/bots", json("POST", input)),
  patchBot: (botId: string, patch: BotPatchInput): Promise<BotView> => request(`/bots/${id(botId)}`, json("PATCH", patch)),
  deleteBot: (botId: string): Promise<{ deleted: true }> => request(`/bots/${id(botId)}`, { method: "DELETE" }),
  botAvatarSeeds: (count = 8): Promise<{ seeds: string[] }> => request(`/bots/avatar-seeds?count=${count}`),
};
