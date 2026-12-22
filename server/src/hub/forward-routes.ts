// `/api/*` 的转发（docs/hub-routes.md 第 2 节）：Hub 自己处理账号、登录和 `/api/hub/*`，其余整段转给**当前
// 登录用户自己的本机**。
//
// 转发的判据是「这个账号绑没绑本机、隧道此刻在不在」，不是「这台实例是不是 Hub」（2.3：只保留这一个接口，
// 真要做混用时代码路径不用重写）。本机不在线回 503 + `hubOffline`，页面顶上据此说一句、连回来后自己消失。
import type { Context, Hono } from "hono";
import type { HubOfflineBody } from "@navi/shared/hub";
import { bindingOfUser } from "./bindings.js";
import { forwardToTunnel } from "./forward.js";
import { routeOfApi } from "./route-split.js";
import { signedIn } from "./routes.js";
import type { TunnelRegistry } from "./tunnel-registry.js";

async function forwardForUser(c: Context, registry: TunnelRegistry, userId: string): Promise<Response> {
  const entry = await registry.online(userId);
  if (entry) return forwardToTunnel(entry, c.req.raw);
  const binding = await bindingOfUser(userId);
  const lastSeen = binding?.lastSeenAt ? { at: binding.lastSeenAt, version: binding.lastVersion } : null;
  const body: HubOfflineBody = {
    error: !binding
      ? "你的账号还没绑定本机：在 Hub 的「我的账号 → 绑定本机」拿一个绑定码，填进自己电脑上 Navi 的「设置 → Hub」"
      : `你的 Navi 不在线${lastSeen ? `，上次在线是 ${lastSeen.at}${lastSeen.version ? `（版本 ${lastSeen.version}）` : ""}` : ""}。在自己电脑上打开 Navi，它会自动连回来`,
    hubOffline: true,
    bound: !!binding,
    lastSeen,
  };
  return c.json(body, 503);
}

/**
 * 挂在账号路由**之前**：`/api/health` 两种装配都有一份，经 Hub 登录了的人问的是他本机的健康（页面断线重连后
 * 拿它比指纹，5.1），没登录的人和探针问的才是 Hub 自己这份。Hub 自己的健康检查另有 `/api/hub/health`。
 */
export function mountForwardedHealth(api: Hono, registry: TunnelRegistry): void {
  api.get("/health", async (c, next) => {
    const me = signedIn(c);
    if (!me) return next();
    return forwardForUser(c, registry, me.userId);
  });
}

/** 挂在全部 Hub 路由**之后**：谁都没认领的 `/api/*` 到这里分流。 */
export function mountForwardCatchAll(api: Hono, registry: TunnelRegistry): void {
  api.all("*", async (c) => {
    const path = new URL(c.req.url).pathname;
    const route = routeOfApi(path);
    if (route.kind === "hub") return c.json({ error: `Hub 上没有 ${c.req.method} ${path} 这个接口` }, 404);
    if (route.kind === "unavailable") return c.json({ error: `经 Hub 访问时不提供：${route.why}`, notViaHub: true }, 403);
    const me = signedIn(c);
    // 身份闸已经把没登录的挡在 401 了；走到这里还认不出人（比如带着回合凭证的 agent），一样不转。
    if (!me) return c.json({ error: "请先登录", needsAuth: true }, 401);
    return forwardForUser(c, registry, me.userId);
  });
}
