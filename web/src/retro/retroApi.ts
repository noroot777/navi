// 工作回顾的端点（server/src/retro/routes.ts）。单独一份同 chat/chatApi.ts：只有这一页用。
//
// 读的时候一律要「看得见的全部项目」：项目勾选、搜索都在页面上就地筛（命中要高亮、折着的经过要
// 自动打开，这两件事都得拿着整份数据才做得了），项目菜单上每个项目几件事也靠这一份数。
import type { RetroDecisionsResult, RetroEventsResult, RetroStatus } from "@navi/shared/retro";
import { json, request } from "../lib/apiClient.ts";

export const retroApi = {
  events: (signal?: AbortSignal): Promise<RetroEventsResult> => request("/retro/events?projects=all", { signal }),
  decisions: (signal?: AbortSignal): Promise<RetroDecisionsResult> => request("/retro/decisions?projects=all", { signal }),
  status: (signal?: AbortSignal): Promise<RetroStatus> => request("/retro/status", { signal }),
  /** 还没整理的回合不等任务空闲、现在就整理；回当前状态。 */
  flush: (): Promise<RetroStatus> => request("/retro/flush", json("POST", {})),
  redo: (projectId: string, day: string): Promise<RetroStatus> => request("/retro/redo", json("POST", { projectId, day })),
};
