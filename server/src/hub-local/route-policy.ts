// 经 Hub 来的一个请求放不放（docs/hub.md 6.2、6.4）。分类表在 route-table.ts，这里只是查表和开关。
//
// 一个请求会匹配好几条注册的路由（`use` 挂的中间件、真正的处理函数、`/api/*` 兜底），**每一条都要放才放**：
// 取最严的那一个，所以中间件挂在哪一类不会把它下面的处理函数放宽。没归类的一条就拒（fail closed）。
import type { HubLocalPermissions } from "@navi/shared/hub";
import { ACCEPT, EXECUTORS, FS_BROWSE, HUB_ONLY, NEVER, OPEN, PREVIEW, TERMINAL } from "./route-table.js";

export type HubRouteClass = "open" | "hubOnly" | "preview" | "never" | keyof HubLocalPermissions;

const TABLE = new Map<string, HubRouteClass>();
for (const [cls, routes] of [
  ["open", OPEN], ["terminal", TERMINAL], ["fsBrowse", FS_BROWSE], ["executors", EXECUTORS],
  ["accept", ACCEPT], ["hubOnly", HUB_ONLY], ["preview", PREVIEW], ["never", NEVER],
] as const) {
  for (const route of routes) {
    if (TABLE.has(route)) throw new Error(`经 Hub 的路由分类里 ${route} 归了两类`);
    TABLE.set(route, cls);
  }
}

/** `method` 是注册时的方法（`GET`、`ALL`…），`routePath` 是注册的路由（`/api/tasks/:id`）。 */
export const hubRouteClassOf = (method: string, routePath: string): HubRouteClass | null => TABLE.get(`${method} ${routePath}`) ?? null;

export const classifiedHubRoutes = (): ReadonlyMap<string, HubRouteClass> => TABLE;

/** 开关关着时的原话。终端那条默认就关，说清为什么。 */
const TOGGLE_REFUSAL: Record<keyof HubLocalPermissions, string> = {
  terminal: "终端与常用命令默认不对经 Hub 来的请求开放（打开后经 Hub 能在这台电脑上执行任意命令）。要用就在这台电脑的 Navi「设置 → Hub」里打开",
  fsBrowse: "机主在这台电脑的 Navi「设置 → Hub」里关掉了经 Hub 浏览本机目录",
  executors: "机主在这台电脑的 Navi「设置 → Hub」里关掉了经 Hub 修改执行器、供应商和 API key（照常能用，只是不能改）",
  accept: "机主在这台电脑的 Navi「设置 → Hub」里关掉了经 Hub 验收、合并、推送：这些只能在这台电脑上点",
};

export type HubVerdict = { ok: true } | { ok: false; status: 403 | 409; error: string; reason: string };

export function hubVerdict(input: {
  method: string;
  path: string;
  routes: ReadonlyArray<{ method: string; path: string }>;
  permissions: HubLocalPermissions;
  /** Hub 随这个请求带来的预览域名（preview-token.ts `hubPreviewOriginOf`），没有是 null。 */
  previewOrigin?: string | null;
}): HubVerdict {
  // `/api` 之外只有一条：Hub 发页面前借本机的页面文档，只读出凭据那个 meta（3.4）。本机别的页面一律不转。
  if (!input.path.startsWith("/api/")) {
    return input.method === "GET" && input.path === "/"
      ? { ok: true }
      : { ok: false, status: 403, error: "经 Hub 只取本机的页面文档（/），本机的其余页面不转", reason: "页面路径" };
  }
  let verdict: HubVerdict = { ok: true };
  for (const route of input.routes) {
    if (route.path !== "/api" && !route.path.startsWith("/api/")) continue;
    const cls = hubRouteClassOf(route.method, route.path);
    if (cls === null) {
      return { ok: false, status: 403, error: `接口 ${route.method} ${route.path} 还没有归类，经 Hub 一律不收`, reason: "没归类" };
    }
    if (cls === "never") {
      return { ok: false, status: 403, error: "经 Hub 访问时不提供这个接口（只在这台电脑上用）", reason: "经 Hub 不提供" };
    }
    if (cls === "preview") {
      if (!input.previewOrigin) return { ok: false, status: 409, error: "这台 Hub 没有配预览域名，经它打不开预览", reason: "没配预览域名" };
      continue;
    }
    if (cls !== "open" && cls !== "hubOnly" && !input.permissions[cls]) {
      verdict = { ok: false, status: 403, error: TOGGLE_REFUSAL[cls], reason: `开关关着：${cls}` };
    }
  }
  return verdict;
}
