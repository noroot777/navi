// Bot 的端点（server/src/bot/routes.ts 及同目录的 memory / schedule / context 路由）。单独一份同 apiTaskMemos.ts：
// api.ts 已经顶到 700 行。对话本身是 `taskId` 那条任务，发消息、读会话照旧走任务那套接口。
import { id, json, request } from "./apiClient.ts";
import { NAVI_HEADERS } from "@navi/shared/http-headers";
import type { TaskListItem } from "@navi/shared";
import type {
  BotContextCommandResult, BotContextView, BotCreateInput, BotDispatchedDay, BotHistoryHit, BotLastLine, BotPatchInput, BotView,
} from "@navi/shared/bot";
import type { BotMemoryBook, BotMemoryChangeView, BotMemoryTurnSummary, BotMemoryView } from "@navi/shared/bot-memory";
import type { BotSchedule, BotSchedulePatch } from "@navi/shared/bot-schedule";

type MemoryWrite = { change: BotMemoryChangeView; book: BotMemoryBook };
const memory = (botId: string, rest = "") => `/bots/${id(botId)}/memory${rest}`;

export const botApi = {
  bots: (signal?: AbortSignal): Promise<BotView[]> => request("/bots", { signal }),
  bot: (botId: string): Promise<BotView> => request(`/bots/${id(botId)}`),
  createBot: (input: BotCreateInput, requestId: string, signal: AbortSignal): Promise<BotView> => {
    const init = json("POST", input);
    const headers = new Headers(init.headers);
    headers.set(NAVI_HEADERS.requestId, requestId);
    return request("/bots", { ...init, headers, signal });
  },
  patchBot: (botId: string, patch: BotPatchInput): Promise<BotView> => request(`/bots/${id(botId)}`, json("PATCH", patch)),
  deleteBot: (botId: string): Promise<{ deleted: true }> => request(`/bots/${id(botId)}`, { method: "DELETE" }),
  botAvatarSeeds: (count = 8): Promise<{ seeds: string[] }> => request(`/bots/avatar-seeds?count=${count}`),
  botLastLine: (botId: string, signal?: AbortSignal): Promise<BotLastLine | null> => request(`/bots/${id(botId)}/last-line`, { signal }),
  botDispatched: (botId: string, signal?: AbortSignal): Promise<BotDispatchedDay<TaskListItem>[]> =>
    request(`/bots/${id(botId)}/dispatched`, { signal }),

  botMemory: (botId: string): Promise<BotMemoryBook> => request(memory(botId)),
  addBotMemory: (botId: string, text: string): Promise<MemoryWrite> => request(memory(botId), json("POST", { text })),
  editBotMemory: (botId: string, item: Pick<BotMemoryView, "id" | "version">, text: string): Promise<MemoryWrite> =>
    request(memory(botId, `/${id(item.id)}`), json("PATCH", { text, version: item.version })),
  deleteBotMemory: (botId: string, item: Pick<BotMemoryView, "id" | "version">): Promise<MemoryWrite> =>
    request(memory(botId, `/${id(item.id)}${item.version ? `?version=${encodeURIComponent(item.version)}` : ""}`), { method: "DELETE" }),
  botMemoryHistory: (botId: string, opts: { before?: string | null; memoryId?: string | null; limit?: number } = {}): Promise<BotMemoryChangeView[]> => {
    const query = new URLSearchParams();
    if (opts.limit) query.set("limit", String(opts.limit));
    if (opts.before) query.set("before", opts.before);
    if (opts.memoryId) query.set("memoryId", opts.memoryId);
    return request(memory(botId, `/history${query.size ? `?${query}` : ""}`));
  },
  undoBotMemoryChange: (botId: string, changeId: string): Promise<MemoryWrite> =>
    request(memory(botId, `/changes/${id(changeId)}/undo`), json("POST", {})),
  botMemoryTurns: (botId: string): Promise<BotMemoryTurnSummary[]> => request(memory(botId, "/turns")),

  botSchedules: (botId: string): Promise<BotSchedule[]> => request(`/bots/${id(botId)}/schedules`),
  patchBotSchedule: (botId: string, scheduleId: string, patch: BotSchedulePatch): Promise<BotSchedule> =>
    request(`/bots/${id(botId)}/schedules/${id(scheduleId)}`, json("PATCH", patch)),
  deleteBotSchedule: (botId: string, scheduleId: string): Promise<{ deleted: true }> =>
    request(`/bots/${id(botId)}/schedules/${id(scheduleId)}`, { method: "DELETE" }),

  botContext: (botId: string): Promise<BotContextView> => request(`/bots/${id(botId)}/context`),
  compactBotContext: (botId: string, focus: string | null): Promise<BotContextCommandResult> =>
    request(`/bots/${id(botId)}/context/compact`, json("POST", { focus })),
  clearBotContext: (botId: string): Promise<BotContextCommandResult> => request(`/bots/${id(botId)}/context/clear`, json("POST", {})),
  searchBotHistory: (botId: string, query: string, signal?: AbortSignal): Promise<BotHistoryHit[]> =>
    request(`/bots/${id(botId)}/history?q=${encodeURIComponent(query)}`, { signal }),
};
