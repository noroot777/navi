// 工作回顾的端点（server/src/retro/routes.ts）。单独一份同 chat/chatApi.ts：只有这一页用。
//
// 项目一律显式列出来。不能空着传 —— 服务端把「没给 projects」当成「看得见的全部」，那正是
// 勾了零个项目时最不该拿到的东西，所以零个项目由调用方自己短路，不发请求。
import type { RetroDecisionsResult, RetroEventsResult, RetroStatus } from "@navi/shared/retro";
import { json, request } from "../lib/apiClient.ts";

const filter = (projectIds: readonly string[], q?: string) => {
  const params = new URLSearchParams({ projects: projectIds.join(",") });
  if (q) params.set("q", q);
  return params.toString();
};

export const retroApi = {
  events: (projectIds: readonly string[], q: string | undefined, signal?: AbortSignal): Promise<RetroEventsResult> =>
    request(`/retro/events?${filter(projectIds, q)}`, { signal }),
  decisions: (projectIds: readonly string[], signal?: AbortSignal): Promise<RetroDecisionsResult> =>
    request(`/retro/decisions?${filter(projectIds)}`, { signal }),
  status: (signal?: AbortSignal): Promise<RetroStatus> => request("/retro/status", { signal }),
  /** 还没整理的回合不等任务空闲、现在就整理。 */
  flush: (): Promise<RetroStatus> => request("/retro/flush", json("POST", {})),
  redo: (projectId: string, day: string): Promise<RetroStatus> => request("/retro/redo", json("POST", { projectId, day })),
};
