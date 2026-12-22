import { useSyncExternalStore } from "react";
import type { FreeWorkflowPreviewState } from "@navi/shared/free-workflow";
import { useViaHub } from "../auth/authContext.ts";
import { hubPresence, subscribeHubPresence } from "../hub/hubPresence.ts";

const hubHasPreview = (): boolean => hubPresence()?.preview === true;

/**
 * 这个页面能不能用预览。经 Hub 打开时看 Hub 配没配预览域名（docs/hub.md 第 13 节）：没配时本机的 `/preview/*`
 * 和 `preview/open` 都到不了，起得来也打不开，点「打开预览」只会在本机白起一份服务。
 * 预览的每个入口（指正那一格、回复框那颗键和服务链接、预览日志、工作流那一站的重启）都问这一处，
 * 别各自去判是不是经 Hub —— 只藏一处，其余几处照样点得进去。
 */
export function usePreviewAvailable(): boolean {
  const viaHub = useViaHub();
  const configured = useSyncExternalStore(subscribeHubPresence, hubHasPreview, hubHasPreview);
  return !viaHub || configured;
}

/**
 * 开着的这份预览是直连启动的，而页面是经 Hub 打开的：那个端口只在那台电脑上，这边打不开，要重开一次
 * （经 Hub 起的一律走代理）。多半是在本机上开着没关的那一份。
 */
export function usePreviewUnreachable(preview: FreeWorkflowPreviewState | null | undefined): boolean {
  return useViaHub() && !!preview?.running && !preview.starting && !preview.proxied;
}

/** 预览的是 Navi 自己，经 Hub 打开时说这一句：登录状态只在本机打开时才带得过去（docs/hub.md 13.8）。 */
export const OWN_NAVI_VIA_HUB = "预览的是 Navi 自己，经 Hub 打开时是未登录的；要带着登录状态看，在那台电脑上打开。";
