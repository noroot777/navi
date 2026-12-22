import { request as httpRequest, Agent, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest, Agent as HttpsAgent } from "node:https";
import { connect } from "node:net";
import { Readable } from "node:stream";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import type { Context, Hono } from "hono";
import { getCookie } from "hono/cookie";
import { alive, readAnyPreview } from "./preview-store.js";
import { previewBase } from "./preview-public.js";
import { rewritePreviewText, rewritePreviewUrl } from "./preview-proxy-rewrite.js";
import { connectionOf, forwardedFor, requestOrigin } from "./auth/remote-access.js";
import { hubPrincipalOf, sessionStillLive, type HubPrincipal } from "./hub-local/principal.js";
import { grantFor, canUsePreview, claimGrant, forkGrant, holdPreviewChannel, type PreviewGrant } from "./preview-access.js";
import { forwardsAppAuth } from "./preview-app-auth.js";
import { handOver, postedPage, splitTicket, takePosted } from "./preview-proxy-posted.js";
import { hubPreviewOriginOf, parsePreviewPath, previewClaimCookie, previewTokenIn } from "./preview-token.js";
import { HUB_FORWARD_HEADERS } from "@navi/shared/hub";
import { isNaviHeaderName } from "@navi/shared/http-headers";
import { attributeName, cookieAttribute, cookieHeaderFor, defaultPath, rememberCookie, type PreviewCookieJar } from "./preview-cookies.js";

export const httpAgent = new Agent({ keepAlive: true });
export const httpsAgent = new HttpsAgent({ keepAlive: true, rejectUnauthorized: false });
const HOP_HEADERS = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);
const LIMIT = 10 * 1024 * 1024;
const HOSTS = ["127.0.0.1", "::1"];

/**
 * 请求落在这张 grant 的哪条道上。`nav` 是地址栏里那个 token —— **不带罐子**；`content`
 * 只出现在已认领客户端拿到的那份页面内容里，罐子只认它。缘由写在 preview-access.ts 顶部。
 *
 * `ownApi` 非空时这一跳**不去被预览的服务**，直接连本机 navi：预览的是 navi 自己的前端那一档
 * 时，`/api` 本来就是打回本机 navi 的（vite 只是中间转一手），而那条会话绝不能从分支启动的
 * dev server 身上过。判据在 open 那一刻定死（见 preview-access.ts 顶部），这里只按上游路径
 * 分流。
 *
 * `hub`：这个请求是经 Hub 隧道来的（hub-local/principal.ts），没有就是直接打到本机的。经 Hub 签发的凭证只在前一种上
 * 有效，别的只在后一种上有效（docs/hub.md 13.2）：收回隧道就收回了前者全部的用法。
 */
export function targetOf(requestPath: string, hub: HubPrincipal | undefined) {
  const asked = parsePreviewPath(requestPath);
  if (!asked || (asked.machine !== null) !== !!hub || (hub && !sessionStillLive(hub))) return null;
  const grant = grantFor(asked.token);
  const stored = readAnyPreview(asked.taskId);
  if (!grant || !grant.hub !== !hub || grant.taskId !== asked.taskId || !stored?.proxyToken || stored.gen !== grant.gen) return null;
  const record = { ...stored, proxyToken: asked.token };
  const service = record.services?.find((s) => s.id === asked.serviceId);
  if (!service?.url || !service.port || service.status !== "ready" || !alive(service.pid)) return null;
  let target: URL;
  try { target = new URL(service.url); } catch { return null; }
  if (target.protocol !== "http:" && target.protocol !== "https:") return null;
  const startupBase = previewBase(stored, service.id);
  const suffix = asked.rest ?? "/";
  const path = target.pathname.startsWith(startupBase) ? startupBase + suffix.slice(1) : suffix;
  const ownApi = grant.ownApi && (suffix === "/api" || suffix.startsWith("/api/")) ? grant.ownApi : null;
  return {
    record, grant, service, ownApi,
    protocol: ownApi ? "http:" : target.protocol,
    port: ownApi?.port ?? service.port,
    path: ownApi ? suffix : path,
    suffix,
    lane: asked.token === grant.nav ? ("nav" as const) : ("content" as const),
    base: previewBase(record, service.id),
    navBase: previewBase({ ...record, proxyToken: grant.nav }, service.id),
  };
}

/**
 * 转发给被代理应用的请求头。除了摘掉逐跳头和 navi 自己的凭证，还有一件**必须**做的：
 * `Sec-Fetch-Site` 得跟着下面重写的 `Origin`/`Host` 一起改，不能原样转发。
 *
 * 预览页是 CSP `sandbox`（无 `allow-same-origin`）出来的 **opaque origin**，浏览器给它
 * 发出的每一个请求盖的章都是 `cross-site`。被代理的应用只要照通行做法拿这个头做 CSRF
 * 判据，预览里的**任何写操作**都会被它自己拒掉 —— 2026-09-09 真出过：预览的是 navi 前端
 * 那一档（`/api` 打回本机 navi），用户在预览里粘 key 登录，换来一句「跨站请求已被拒绝
 * （写操作只接受本站发起）」，而他明明就在自己这台 navi 上。Origin 早就重写成了应用自己
 * 的地址，却因为 `Sec-Fetch-Site` 的优先级更高（见 auth/middleware.ts 的
 * `crossSiteRejection`）而完全不起作用。
 *
 * 「是不是本人发的」这道判据在**外层**，不在这里：路径里 48 位随机 token + grant 校验
 * （`canUsePreview`）+ 外来 `Origin` 一律 403。能走到这一行的请求已经认定是本人从预览里
 * 发的，所以对内一律 `same-origin`；`none`（地址栏直接打开的顶层导航）保持原样 —— 它比
 * `same-origin` 宽松不了，改写反而会抹掉「这是用户自己敲进去的」这个事实。
 *
 * **浏览器没盖章的时候也得盖。** `Sec-Fetch-*` 只发给可信来源，明文 http + 局域网 IP
 * 一个都收不到（`looksLikeNavigation` 那段同一件事）——2026-09-10 用户在 `172.16.88.252:4317`
 * 的预览里粘 key 登录，又吃了一次「跨站请求已被拒绝（写操作只接受本站发起）」。这一次不是
 * 章盖错了，是**根本没有章**，于是判据落到下一档：我们自己重写的那个 `Origin`。它写的是
 * 上游自己的地址（`localhost:<上游端口>`），直连上游时跟 `Host` 对得上；可上游是 vite，
 * `/api` 还要再转一跳回 navi，vite 的 `changeOrigin` 只改 `Host` 不改 `Origin` —— 到 navi 手上
 * 就成了「Origin=localhost:42651、Host=127.0.0.1:4317」，一对不上就拒。
 *
 * 所以 `Origin` 和这个章是一对，要造一起造：只造 `Origin` 而把章留空，等于亲手把一个对不上
 * 的来源塞给下游，比两个都不发还糟。「本来没有的头不许凭空造」这条原则仍然管着**别的**头，
 * 这两个是例外，因为它们描述的是「谁发的」，而这件事在这一层已经由 token + grant 判定过了。
 *
 * **改写之前先把原样的 `Origin`/`Sec-Fetch-Site` 留给 `forwardsAppAuth` 用**：鉴权头转不
 * 转发全靠这两个头认来源，归一化之后就再也分不出「预览页自己发的」和「navi 页面发的」了。
 *
 * **`client` 非空 = 这个请求不是本机直连进来的，如实盖上 `X-Forwarded-For`（值是我们自己看到的
 * 对端地址）。** 客户端自己带的转发头照旧摘掉（那是它说的，不作数），但我们这一跳确实是在替别人转：到上游走的是回环，
 * 被预览的服务又多半把 `/api` 再转回这台 navi，而 navi 自用模式下认「回环 + 没有转发头」为机主
 * 本人（auth/remote-access.ts）。不盖这个章，别的设备经预览绕一圈回来就成了本机直连 —— 比它
 * 自己的凭证拿到的还多。盖上之后那一跳只认它自己带得出的凭证（`/api` 直连那条路的罐子里是它
 * 的设备凭证，设备被请出去就跟着失效）。本机直连的不盖：机主在自己机器上开预览，照旧。
 */
export function forwardedHeaders(input: Headers | IncomingHttpHeaders, jar: PreviewCookieJar, upstreamPath: string, client: string | null): Record<string, string> {
  const entries = input instanceof Headers ? [...input.entries()] : Object.entries(input).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : v ?? ""]);
  const result: Record<string, string> = {};
  const pick = (name: string) => entries.find(([k]) => k.toLowerCase() === name)?.[1].trim();
  const connection = pick("connection")?.toLowerCase().split(",").map((s) => s.trim()) ?? [];
  for (const [key, value] of entries) {
    const k = key.toLowerCase();
    if (HOP_HEADERS.has(k) || connection.includes(k) || ["host", "cookie", "authorization", "origin", "referer", "accept-encoding", "content-length", "sec-fetch-site"].includes(k) || isNaviHeaderName(k) || k.startsWith("x-forwarded-") || k === "forwarded" || k === "x-real-ip") continue;
    result[k] = value;
  }
  const site = pick("sec-fetch-site");
  const auth = pick("authorization");
  if (auth && forwardsAppAuth(auth, pick("origin"), site)) result.authorization = auth;
  result["sec-fetch-site"] = site?.toLowerCase() === "none" ? "none" : "same-origin";
  // 往上游发什么 cookie，**只认罐子**，浏览器带回来的一概不作数。两条理由：
  // ① 在沙箱 opaque origin 下它本来就是空的（见 preview-cookies.ts 开头）；
  // ② 发回浏览器的那份被重挂在预览前缀上，Path 信息已经不在了 —— 拿它当来源，
  //    `Path=/private` 的凭证又会从 `/public` 溜出去，正是罐子要防的事。
  // 发回浏览器仍然照发（见 scopedCookie），那是给页面里的 `document.cookie` 看的。
  const cookie = cookieHeaderFor(jar, upstreamPath);
  if (cookie) result.cookie = cookie;
  result["accept-encoding"] = "identity";
  if (client) result["x-forwarded-for"] = client;
  return result;
}

const COOKIE_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/**
 * 发回浏览器的那一份。它**不是**会话赖以存活的那份（那是罐子），只是让页面里的
 * `document.cookie` 还能读到自己设的东西；浏览器收不下也不影响预览可用。
 *
 * Path 按原样映射到预览前缀底下（`/private` → `<base>private`），而不是一律挂成
 * `<base>`：挂成 `<base>` 就等于把应用自己的 Path 作用域抹平了。
 */
function scopedCookie(value: string, base: string, token: string, upstreamPath: string): string | null {
  const [pair, ...attributes] = value.split(";");
  const equals = pair.indexOf("=");
  if (equals <= 0) return null;
  const name = pair.slice(0, equals).trim();
  if (!COOKIE_NAME_RE.test(name)) return null;
  const declared = cookieAttribute(attributes, "path");
  const path = declared?.startsWith("/") ? declared : defaultPath(upstreamPath);
  const kept = attributes.filter((s) => !["domain", "path", "samesite"].includes(attributeName(s)));
  return `ashpv_${token}_${Buffer.from(name).toString("hex")}${pair.slice(equals)}; Path=${base}${path.slice(1)}; SameSite=Lax;${kept.join(";")}`;
}

/** 预览前缀里「一张凭证」那一层：`/preview/<task>/<token>/`。 */
const previewGroup = (base: string) => base.split("/").slice(0, 4).join("/") + "/";

/**
 * 这个请求是不是「浏览器在开一个页面」。只有这种请求才会把我们种的 Lax cookie 带回来：
 * 沙箱文档发出的子资源（脚本、样式、图片、XHR、iframe…）一律按跨站处理，一个 cookie 都不
 * 带（2026-09-10 在明文 http + 局域网 IP 上逐类实测过）。
 *
 * 判得准不准**不决定会话安不安全** —— 会话的钥匙是内容 token，不在地址栏里（见
 * preview-access.ts 顶部）。这里只回答两件事：地址栏那条道上要不要认领/分叉；内容 token
 * 是不是正要溜进地址栏，得把它换回地址栏那个 token。
 *
 * `Sec-Fetch-*` 只发给可信来源（明文 + 局域网 IP 收不到），于是只能「有就用，没有就退回
 * Accept + 没有 Origin」。代价是明文下同源 iframe 跟顶层导航长得一模一样，会被当成另一个
 * 客户端分走一张自己的凭证（它本来也带不回 cookie，会话本来就保不住）。
 *
 * 用 POST 开的页面不在这里：换道要重走一遍，POST 不能重走，见 preview-proxy-posted.ts。
 */
function looksLikeNavigation(method: string, header: (name: string) => string | undefined): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  const dest = header("sec-fetch-dest");
  if (dest) return dest === "document";
  return !header("origin") && (header("accept") ?? "").includes("text/html");
}

/**
 * 这个请求是不是「把一个页面装进 iframe」（工作台里的预览就是这么开的）。
 *
 * 它和顶层导航有两处不同，所以单走一条路，不并进 `looksLikeNavigation`：
 *  · 这一帧的地址不在地址栏里，没有「内容 token 溜进地址栏」这回事；
 *  · 沙箱里的文档自己刷新、跳转时算跨站，认领 cookie 带不回来，不能靠它续上会话。
 * 所以认领之后整帧都待在内容那条道上：刷新、跳转、应用改地址都不离开，会话跟着内容 token 走。
 * 明文 + 局域网收不到 `Sec-Fetch-*`，认不出来，照旧按上面那条兜底。
 */
const loadsFrame = (method: string, dest: string | undefined): boolean => method === "GET" && dest === "iframe";

export async function loopback(port: number): Promise<string> {
  for (const host of HOSTS) {
    const ok = await new Promise<boolean>((resolve) => {
      const socket = connect({ host, port });
      const done = (value: boolean) => { socket.destroy(); resolve(value); };
      socket.setTimeout(1000, () => done(false));
      socket.once("connect", () => done(true)); socket.once("error", () => done(false));
    });
    if (ok) return host;
  }
  throw new Error("预览服务无法连接");
}

function securityHeaders(origin: string, bases: readonly string[]): Record<string, string> {
  const groups = [...new Set(bases.map(previewGroup))];
  const http = groups.map((group) => origin + group).join(" ");
  const sockets = groups.map((group) => origin.replace(/^http/, "ws") + group).join(" ");
  return {
    "content-security-policy": `sandbox allow-scripts allow-forms allow-modals allow-downloads allow-popups; connect-src ${http} ${sockets}; form-action ${http}; frame-src ${http}; worker-src 'none'`,
    "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "cache-control": "no-store",
    "access-control-allow-origin": "null", "access-control-allow-credentials": "true",
    "access-control-allow-methods": "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS", "vary": "Origin",
  };
}

/** 这个请求拿得出认领这张凭证时种下的暗号。暗号只在地址栏那条道上带得回来。 */
const claimedBy = (c: Context, grant: PreviewGrant): boolean =>
  grant.client !== null && getCookie(c, previewClaimCookie(grant.nav)) === grant.client;

/** 浏览器眼里的地址。经 Hub 来的是 Hub 的预览域名，不是这一跳的 Host（那是 Hub 写的 `navi-local`）；没配回 null。 */
function originOf(c: Context): string | null {
  if (hubPrincipalOf(c.req.raw)) return hubPreviewOriginOf(c.req.header(HUB_FORWARD_HEADERS.previewOrigin));
  const { host, origin } = new URL(c.req.url);
  return c.req.header("x-forwarded-proto") === "https" ? `https://${host}` : origin;
}

/**
 * 内容 token 是罐子的钥匙，只该活在页面内容里，不能留在顶层页面的地址栏里（preview-access.ts 顶部）：用户复制出去的那串
 * 就又成了钥匙，绕开导航直接发 XHR 的人照样能借走会话。
 *
 * 所以这一层套在代理外面，只看凭证和道，**不看要的是哪个服务、它还在不在、代理回了什么**：同一张凭证管着几个服务，
 * 点到停掉的那个只得到一句 404，可地址里的钥匙照样开得了还在跑的那个。GET 先换道再说；POST 不能重走，代理回的不论是
 * 什么都扣下来，到地址栏那条道上取（preview-proxy-posted.ts）。
 */
export function mountPreviewProxy(app: Hono): void {
  app.all("/preview/*", async (c) => {
    const { pathname, search: query } = new URL(c.req.url);
    const token = previewTokenIn(pathname);
    const grant = token === null ? null : grantFor(token);
    if (!token || !grant) return proxy(c, false);
    const header = (name: string) => c.req.header(name);
    const inContent = token !== grant.nav;
    const { ticket, search } = splitTicket(query);
    // 来取刚才那个 POST 的应答。地址栏那条道上要带着暗号；内容那条道上 token 本身就是凭据，但顶层页面不许在那条道上取。
    if (ticket && c.req.method === "GET" && !grant.hub === !hubPrincipalOf(c.req.raw)
      && (inContent ? header("sec-fetch-dest") !== "document" : claimedBy(c, grant)) && await canUsePreview(grant)) {
      const answer = takePosted(ticket, grant);
      if (answer) return answer;
    }
    if (!inContent) return proxy(c, false);
    const inNav = pathname.replace(`/${token}`, `/${grant.nav}`) + search;
    if (looksLikeNavigation(c.req.method, header)) {
      c.header("cache-control", "no-store");
      return c.redirect(inNav, 302);
    }
    const posted = postedPage(c.req.method, header);
    if (!posted) return proxy(c, false);
    const response = await proxy(c, true).catch((error) => {
      console.error("[navi] 预览代理出错:", error);
      return c.text("预览出错了，请查看任务的预览日志。", 500);
    });
    return handOver(posted, grant, response, { nav: inNav, content: pathname + search }, securityHeaders(originOf(c) ?? "", [pathname, inNav]));
  });
}

/**
 * 把请求转给被预览的服务。地址里的随机凭证只授予这一代预览；HTML 的 opaque origin 与受限 connect-src 隔离 navi 会话。
 * `held`：应答不直接给浏览器，先扣着等它换条连接来取。
 */
async function proxy(c: Context, held: boolean): Promise<Response> {
  const requested = new URL(c.req.url);
  const hub = hubPrincipalOf(c.req.raw);
  const externalOrigin = originOf(c);
  if (!externalOrigin) return c.text("这台 Hub 没有配预览域名", 404);
  const target = targetOf(requested.pathname, hub);
  if (!target || !(await canUsePreview(target.grant))) return c.text("预览不存在、已过期或无权访问，请从任务重新打开。", 404);
  const origin = c.req.header("origin");
  if (origin && origin !== "null" && origin !== (hub ? externalOrigin : requested.origin)) return c.text("预览不接受其它站点的请求", 403);
  if (!requested.pathname.endsWith("/") && requested.pathname === target.base.slice(0, -1)) return c.redirect(target.base + requested.search, 307);
  if (c.req.method === "OPTIONS") {
    const preflight = securityHeaders(externalOrigin, [target.base]);
    const headers = c.req.header("access-control-request-headers");
    if (headers) preflight["access-control-allow-headers"] = headers;
    return new Response(null, { status: 204, headers: preflight });
  }
  const token = target.record.proxyToken!;
  const navigation = looksLikeNavigation(c.req.method, (name) => c.req.header(name));
  const framed = loadsFrame(c.req.method, c.req.header("sec-fetch-dest"));
  const { search } = splitTicket(requested.search);
  const known = claimedBy(c, target.grant);
  const claimNow = (): string => {
    const life = Math.max(1, Math.round((target.grant.expires - Date.now()) / 1000));
    return `${previewClaimCookie(token)}=${claimGrant(target.grant)}; Path=${previewGroup(target.base)}; Max-Age=${life}; HttpOnly; SameSite=Lax`;
  };
  // 装进 iframe 的第一下：没人认领过就由它认领（暗号照样种下，应用从这一帧里弹出的窗口还是同一个客户端），再换到内容
  // 那条道上。已经有人认领、又拿不出暗号的不换 —— 那是别人复制走的地址，往下走，配空罐子。
  if (framed && target.lane === "nav" && (target.grant.client === null || known)) {
    if (target.grant.client === null) c.header("set-cookie", claimNow());
    c.header("cache-control", "no-store");
    return c.redirect(requested.pathname.replace(`/${token}/`, `/${target.grant.content}/`) + search, 302);
  }
  let claim: string | null = null;
  if (navigation) {
    if (target.grant.client === null) {
      claim = claimNow();
    } else if (!known) {
      const forked = forkGrant(token);
      if (!forked) return c.text("预览不存在、已过期或无权访问，请从任务重新打开。", 404);
      c.header("cache-control", "no-store");
      return c.redirect(requested.pathname.replace(`/${token}/`, `/${forked}/`) + search, 302);
    }
  }
  // 能用罐子的只有两种请求：走内容 token 的（钥匙本身就是凭据），和刚在上面验过客户端的
  // 那次导航（页面得能拿到自己的会话，上游也常在这一趟才把会话 cookie 种下来 —— 没验过的
  // 导航在上面就分叉走了，走不到这里）。其余的 —— 地址栏那条道上的 XHR、fetch、SSE、
  // WebSocket —— 一律配一个空罐子：它们证明不了自己是谁，而地址是可以被复制走的。
  const trusted = target.lane === "content" || navigation;
  // 走 `/api` 那一跳的用它自己的罐子（那条 navi 会话只活在那里）；其余照旧。两条道的规矩
  // 不变：没验过客户端的请求一律配空罐子，`/api` 也不例外。
  const jar = trusted ? target.ownApi?.jar ?? target.grant.jar : new Map();
  // 页面内容改写到内容 token 上（认领之后才有），Location 留在请求自己这条道上。
  const view = trusted && target.grant.content ? { ...target.record, proxyToken: target.grant.content } : target.record;
  const viewBase = previewBase(view, target.service.id);
  const safety = securityHeaders(externalOrigin, [target.base, viewBase]);
  // 这一趟借着这张凭证活着：凭证一没（preview-access.ts「活不过」一节）当场掐断 —— 还没等到的应答、
  // 正在往外流的应答（事件流）都跟着断。掐的是客户端那条连接：它一断，上游那一头由下面的 abort
  // 和流的取消带走，和客户端自己走掉是同一条路；进程内派发没有连接可掐，才直接断上游。
  let upstream: { destroy(): void } | null = null;
  let streaming = false;
  const client = connectionOf(c);
  // 扣着等人来取的不掐这条连接：它早就答完了，取走应答的是另一条，断上游才断得到那边。
  const release = holdPreviewChannel(target.grant, () => (held ? upstream : client ?? upstream)?.destroy());
  try {
    const hostname = await loopback(target.port);
    if (!targetOf(requested.pathname, hub)) return c.text("预览已关闭", 404);
    const headers = forwardedHeaders(c.req.raw.headers, jar, target.path, forwardedFor(requestOrigin(c)));
    headers.host = `localhost:${target.port}`;
    headers.origin = `${target.protocol}//localhost:${target.port}`;
    headers["x-forwarded-prefix"] = viewBase.slice(0, -1);
    const secure = target.protocol === "https:";
    const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      const req = (secure ? httpsRequest : httpRequest)({
        hostname, port: target.port, path: target.path + search, method: c.req.method,
        headers, agent: secure ? httpsAgent : httpAgent,
      }, (res) => { req.setTimeout(0); upstream = res; resolve(res); });
      upstream = req;
      req.once("error", reject);
      req.setTimeout(30_000, () => req.destroy(new Error("预览服务响应超时")));
      const abort = () => req.destroy();
      c.req.raw.signal.addEventListener("abort", abort, { once: true });
      req.once("close", () => c.req.raw.signal.removeEventListener("abort", abort));
      if (c.req.raw.body) Readable.fromWeb(c.req.raw.body as never).on("error", (e) => req.destroy(e)).pipe(req);
      else req.end();
    });
    const result = new Headers();
    for (const [k, value] of Object.entries(response.headers)) {
      if (!value || HOP_HEADERS.has(k) || ["set-cookie", "content-security-policy", "content-security-policy-report-only", "content-length", "x-frame-options", "clear-site-data", "service-worker-allowed", "access-control-allow-origin", "access-control-allow-credentials"].includes(k)) continue;
      result.set(k, Array.isArray(value) ? value.join(", ") : value);
    }
    for (const cookie of response.headers["set-cookie"] ?? []) {
      // 先记进罐子（这是会话能不能活下来的那一份），再改写一份发给浏览器（能收下就收）。
      rememberCookie(jar, cookie, target.path);
      const rewritten = scopedCookie(cookie, target.base, token, target.path);
      if (rewritten) result.append("set-cookie", rewritten);
    }
    const location = result.get("location");
    if (location) result.set("location", rewritePreviewUrl(location, target.base, target.record));
    const type = result.get("content-type") ?? "";
    for (const [k, v] of Object.entries(safety)) result.set(k, v);
    if (claim) result.append("set-cookie", claim);
    const status = response.statusCode ?? 502;
    if (c.req.method === "HEAD" || [204, 205, 304].includes(status)) { response.resume(); return new Response(null, { status, headers: result }); }
    if (/text\/html|(?:javascript|ecmascript)|text\/css/.test(type)) {
      const chunks: Buffer[] = [];
      let length = 0;
      for await (const chunk of response) {
        length += chunk.length;
        if (length > LIMIT) { response.destroy(); throw new Error("预览文本资源超过 10 MB"); }
        chunks.push(Buffer.from(chunk));
      }
      let data = Buffer.concat(chunks);
      const encoding = result.get("content-encoding");
      if (encoding === "gzip") data = gunzipSync(data, { maxOutputLength: LIMIT });
      else if (encoding === "br") data = brotliDecompressSync(data, { maxOutputLength: LIMIT });
      else if (encoding === "deflate") data = inflateSync(data, { maxOutputLength: LIMIT });
      else if (encoding && encoding !== "identity") throw new Error("预览资源使用了不支持的压缩格式");
      result.delete("content-encoding"); result.delete("etag");
      return new Response(rewritePreviewText(data.toString("utf8"), type, viewBase, view, target.path, target.navBase), { status, headers: result });
    }
    streaming = true;
    response.once("close", release);
    return new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, { status, headers: result });
  } catch {
    // 这一趟没把暗号送出去，就别把凭证钉在一个收不到暗号的客户端上 —— 否则它下次导航
    // 会被当成「另一个客户端」分叉走。
    if (claim) target.grant.client = null;
    return c.text("预览服务无法连接或响应异常，请查看任务的预览日志。", 502);
  } finally {
    if (!streaming) release();
  }
}
