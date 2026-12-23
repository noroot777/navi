// `/api/*` 的转发（docs/hub-routes.md 第 2 节）：Hub 自己处理账号、登录和 `/api/hub/*`，其余整段转给**当前
// 登录用户名下、请求指明的那一台本机**。名下只有一台时不用指明；有好几台而没指明、或者指明的那台不在名下，
// 回 409 + `hubMachine`，读写都不转（machine-pick.ts）。接口从不替人挑一台。
//
// 转发的判据是「这个账号绑没绑本机、隧道此刻在不在」，不是「这台实例是不是 Hub」（2.3：只保留这一个接口，
// 真要做混用时代码路径不用重写）。本机不在线回 503 + `hubOffline`，页面顶上据此说一句、连回来后自己消失。
import type { Context, Hono } from "hono";
import { hubMachineId, readHubMachine, type HubOfflineBody } from "@navi/shared/hub";
import { parseHubPagePath } from "../page-token.js";
import { forwardToTunnel } from "./forward.js";
import { machineError, naviOf, pickMachine } from "./machine-pick.js";
import { openPreview } from "./preview-open.js";
import { isPreviewOpen, routeOfApi } from "./route-split.js";
import { signedIn } from "./routes.js";
import { hubPreviewUrl } from "./settings.js";
import type { TunnelRegistry } from "./tunnel-registry.js";

/** 请求指明的机器编号。任务做出来的网页（page-host.ts）自己的链接里没有 `?machine=`，机器写在地址的令牌里。 */
function machineAsked(c: Context): string | null {
  const url = new URL(c.req.url);
  const page = parseHubPagePath(url.pathname);
  return page ? hubMachineId(page.machine) : readHubMachine(url.search);
}

async function forwardForUser(c: Context, registry: TunnelRegistry, userId: string): Promise<Response> {
  const pick = await pickMachine(userId, machineAsked(c));
  if (pick.kind === "unspecified" || pick.kind === "unknown") return c.json(machineError(pick.kind), 409);
  const binding = pick.kind === "ok" ? pick.binding : null;
  const entry = binding && await registry.online(userId, binding.fingerprint);
  if (entry) return forwardToTunnel(entry, c.req.raw);
  const lastSeen = binding?.lastSeenAt ? { at: binding.lastSeenAt, version: binding.lastVersion } : null;
  const body: HubOfflineBody = {
    error: !binding
      ? "你的账号还没绑定本机：在 Hub 的「我的账号 → 绑定本机」拿一个绑定码，填进自己电脑上 Navi 的「设置 → Hub」"
      : `${naviOf(binding, pick.machines)} 不在线${lastSeen ? `，上次在线是 ${lastSeen.at}${lastSeen.version ? `（版本 ${lastSeen.version}）` : ""}` : ""}。在${pick.machines.length > 1 ? "那台" : "自己"}电脑上打开 Navi，它会自动连回来`,
    hubOffline: true,
    bound: !!binding,
    lastSeen,
  };
  return c.json(body, 503);
}

/**
 * 挂在账号路由**之前**：`/api/health` 两种装配都有一份，经 Hub 登录了的人问的是他那台本机的健康（页面断线重连后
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
    const previewOrigin = isPreviewOpen(path) ? await hubPreviewUrl() : "";
    const route = previewOrigin ? { kind: "forward" as const } : routeOfApi(path);
    if (route.kind === "hub") return c.json({ error: `Hub 上没有 ${c.req.method} ${path} 这个接口` }, 404);
    if (route.kind === "unavailable") return c.json({ error: `经 Hub 访问时不提供：${route.why}`, notViaHub: true }, 403);
    const me = signedIn(c);
    // 身份闸已经把没登录的挡在 401 了；走到这里还认不出人（比如带着回合凭证的 agent），一样不转。
    if (!me) return c.json({ error: "请先登录", needsAuth: true }, 401);
    if (previewOrigin) return openPreview(c, registry, await pickMachine(me.userId, readHubMachine(new URL(c.req.url).search)), me.userId, previewOrigin);
    return forwardForUser(c, registry, me.userId);
  });
}
