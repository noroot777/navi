// 身份闸里经 Hub 来的那一支（docs/hub.md 6.2）。auth/middleware.ts 的 authGate 在判模式之前先调这里：Request
// 登记过 Hub 身份（principal.ts）就只走这一支，不许再落到 agent / 自用模式 / cookie 任何一支 —— 自用模式那一支
// 会把它当成机主直连。
//
// 依次核对：它来的那条会话没被收回、绑定还开着、实例还是自用的（只有自用的 Navi 能经 Hub 访问：多人实例里
// 「机主」是谁说不清，这个身份是机主管理员，不能在转多人以后留成一个名册之外的管理员入口）、没带别的凭证（Hub 已经去掉，本机再拒一道，同 imGate）、路由分类
// 和权限开关（route-policy.ts）。放行的以机主身份往下走；写操作和被拒的请求都留账（audit.ts）。
//
// 不另做跨站检查：浏览器到 Hub 那一跳由 Hub 的身份闸查过（Origin 比的是 Hub 的域名），隧道里这一跳的 Host
// 是 Hub 写的 `navi-local`，拿来比只会误拒。
import type { Context, Next } from "hono";
import { matchedRoutes } from "hono/route";
import { HUB_FORWARD_HEADERS } from "@navi/shared/hub";
import { NAVI_HEADERS, headerNameGenerations } from "@navi/shared/http-headers";
import { setActor, SINGLE_USER_ID, type Actor } from "../auth/context.js";
import { isMultiUser } from "../auth/mode.js";
import { hubPreviewOriginOf } from "../preview-token.js";
import { noteHubAudit } from "./audit.js";
import { hubConnector } from "./connector.js";
import { hubPrincipalOf, sessionStillLive, type HubPrincipal } from "./principal.js";
import { hubVerdict } from "./route-policy.js";
import { hubBinding } from "./state.js";

const WRITES = new Set(["POST", "PUT", "PATCH", "DELETE"]);
/** 用 POST 只因为一次要问一批路径，什么都不改。会话画到哪问到哪，记下来会把真正的操作从留账里挤出去。 */
const ASKS = /^\/api\/tasks\/[^/]+\/file\/locate$/;

/** 浏览器经 Hub 带来的凭证一定是伪造的或者漏网的：本机只认「这条隧道绑的是谁」。真人动作凭据照收，本机拿它核对。 */
const FORBIDDEN_HEADERS = [
  "cookie", "authorization", "proxy-authorization", "x-navi-setup-token",
  ...[NAVI_HEADERS.sourceTaskId, NAVI_HEADERS.turnToken, NAVI_HEADERS.directionToken, NAVI_HEADERS.hostToken].flatMap(headerNameGenerations),
];

export function hubActor(principal: HubPrincipal): Actor {
  // 本机是自用的（只有自用的 Navi 能绑 Hub，routes.ts），经 Hub 来的就是机主本人在别处操作。
  return { kind: "hub", userId: SINGLE_USER_ID, role: "admin", name: `经 Hub · ${principal.hubName}` };
}

export async function hubGate(c: Context, next: Next): Promise<Response | void | null> {
  const principal = hubPrincipalOf(c.req.raw);
  if (!principal) return null;
  const { method, path } = c.req;
  const deny = (status: 403 | 409, error: string, reason: string): Response => {
    noteHubAudit({ hubUser: principal.hubName, method, path, status, denied: reason });
    return c.json({ error, hubDenied: true }, status);
  };
  const binding = await hubBinding();
  if (!sessionStillLive(principal) || !binding?.enabled) return deny(403, "经 Hub 的访问已经收回（解绑了，或者关掉了「允许经 Hub 访问」）", "已收回");
  if (await isMultiUser()) {
    // 绑着的不让转多人（auth/mode.ts），走到这里是和一次在途的绑定撞上了：顺手把隧道收掉。
    void hubConnector.sync().catch(() => {});
    return deny(403, "这台 Navi 已经是多人实例，不再接受经 Hub 的访问", "多人模式");
  }
  if (FORBIDDEN_HEADERS.some((name) => c.req.header(name) !== undefined)) return deny(403, "经 Hub 来的请求不应携带其它凭证", "带了凭证头");
  const verdict = hubVerdict({ method, path, routes: matchedRoutes(c), permissions: binding.permissions, previewOrigin: hubPreviewOriginOf(c.req.header(HUB_FORWARD_HEADERS.previewOrigin)) });
  if (!verdict.ok) return deny(verdict.status, verdict.error, verdict.reason);
  setActor(c, hubActor(principal));
  await next();
  if (WRITES.has(method) && !ASKS.test(path)) noteHubAudit({ hubUser: principal.hubName, method, path, status: c.res.status, denied: null });
}
