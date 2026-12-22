import { useViaHub } from "../auth/authContext.ts";

/**
 * 这个页面能不能用预览。经 Hub 打开时第一期不提供（docs/hub.md 3.1）：本机的 `/preview/*` 和
 * `preview/open` 经 Hub 都不转，起得来也打不开，点「打开预览」只会在本机白起一份服务。
 * 预览的每个入口（指正那一格、回复框那颗键和服务链接、预览日志、工作流那一站的重启）都问这一处，
 * 别各自去判是不是经 Hub —— 只藏一处，其余几处照样点得进去。
 */
export function usePreviewAvailable(): boolean {
  return !useViaHub();
}
