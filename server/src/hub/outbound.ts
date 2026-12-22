// 本机往 Hub 的出站连接（docs/hub.md 第 9 节「本机客户端的 Windows 行为」）。拨隧道（tunnel-dial.ts）和问 Hub 的那几句
// （hub-local/hub-client.ts）都从这里拿连接，所以代理、证书和报错只有一份。
//
//  · 代理：和 LLM 转发同一套判据（proxy-route.ts）——环境变量优先，其次系统代理。系统那份由 server 自己现读（带缓存），
//    每次拨号前现问，所以换了网、开关了代理都跟着变；Windows 上开着 PAC / 自动检测的，交给系统算这一个地址
//    （proxyRouteFor）。走代理一律用 HTTP CONNECT：隧道的 Upgrade 和 TLS 都在 CONNECT 里面，代理看不到，也不用懂。
//  · 证书：Node 自带的根证书 + 系统证书库（`tls.getCACertificates("system")`，效果同 `--use-system-ca`，但只作用于
//    Hub 这几条连接）。会解密 TLS 的公司代理把自己的根证书装进了系统证书库，这样就认。
//  · 报错：证书不受信、代理那一跳的问题、连不上 Hub 分开说（`hubNetFailure`），设置页的标题照它写。
import net, { type Socket } from "node:net";
import type { Duplex } from "node:stream";
import tls from "node:tls";
import type { HubNetFailureKind } from "@navi/shared/hub";
import { describeRoute, forgetAutoRoute, proxyRouteFor, redactProxy, type ProxyRoute } from "../proxy-route.js";

const SYSTEM_CA_TTL_MS = 5 * 60_000;
let trusted: { at: number; ca: string[] } | null = null;

/** 认哪些根证书：Node 自带的（含 NODE_EXTRA_CA_CERTS）加系统证书库。系统证书库会变（公司下发了新根证书），五分钟重读一次。 */
export function hubTrustedCa(): string[] {
  if (trusted && Date.now() - trusted.at < SYSTEM_CA_TTL_MS) return trusted.ca;
  let system: string[] = [];
  try {
    system = tls.getCACertificates("system");
  } catch (error) {
    console.warn(`[navi] Hub 连接：读系统证书库失败，只认 Node 自带的根证书：${(error as Error).message}`);
  }
  trusted = { at: Date.now(), ca: [...new Set([...tls.getCACertificates("default"), ...system])] };
  return trusted.ca;
}

/**
 * 连 Hub 失败。`code`：底层的系统或 TLS 错误码（`ECONNREFUSED`、`SELF_SIGNED_CERT_IN_CHAIN`…），代理那一跳自己的
 * 失败是 `PROXY_AUTH`（407）、`PROXY_REFUSED`（别的非 2xx）、`PROXY_BLOCKED`（判不出该走哪个代理，不直连）。
 * `proxy`：经的哪个代理（不含凭据），直连是 null；`stage`：坏在代理那一跳还是 Hub 那一跳。
 */
export class HubNetError extends Error {
  constructor(message: string, readonly code: string | undefined, readonly proxy: string | null, readonly stage: "proxy" | "hub") {
    super(message);
  }
}

export type HubRoute = { proxy: string | null; authorization?: string; describe: string };

/** 这一次连 Hub 走哪条路。判不出（系统代理读不到、PAC 问不出来）就抛 PROXY_BLOCKED，不拿直连顶上。 */
export async function hubRoute(hubUrl: string): Promise<HubRoute> {
  const { plan, route } = await proxyRouteFor(hubUrl);
  if (route.blocked) throw new HubNetError(route.reason ?? "判不出该走哪个代理", "PROXY_BLOCKED", null, "proxy");
  return { proxy: route.proxy, ...(route.authorization ? { authorization: route.authorization } : {}), describe: describeRoute(plan, route as ProxyRoute) };
}

const isCertCode = (code: string | undefined) => !!code && (CERT_CODES.has(code) || /^ERR_TLS_CERT|CERT_/.test(code));
const CERT_CODES = new Set([
  "SELF_SIGNED_CERT_IN_CHAIN", "DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_GET_ISSUER_CERT", "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "CERT_UNTRUSTED", "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_SIGNATURE_FAILURE",
]);

/**
 * 拿一条到 Hub 的连接：直连，或者先向代理 CONNECT 再在里面接着走。`https:` 的 Hub 回已握好 TLS 的 socket（证书按
 * hubTrustedCa 核，`ca` 给了就只认它，测试和内网用）。超过 `timeoutMs` 没拿到就失败。
 */
export async function openHubSocket(hubUrl: string, options: { ca?: string | Buffer; timeoutMs: number }): Promise<Socket> {
  const hub = new URL(hubUrl);
  const secure = hub.protocol === "https:";
  const host = hub.hostname.replace(/^\[|\]$/g, "");
  const port = Number(hub.port) || (secure ? 443 : 80);
  const route = await hubRoute(hubUrl);
  const shown = route.proxy ? redactProxy(route.proxy, !!route.authorization) : null;
  return new Promise<Socket>((resolve, reject) => {
    let settled = false;
    let stage: "proxy" | "hub" = route.proxy ? "proxy" : "hub";
    let current: Socket | null = null;
    const fail = (message: string, code: string | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      current?.destroy();
      forgetAutoRoute(hubUrl);
      reject(new HubNetError(message, code, shown, stage));
    };
    const done = (socket: Socket) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // 交出去到 http 客户端挂上自己的监听之间隔着一拍，这一拍里的错误不能变成未捕获异常；之后的错误照样会让它关掉。
      socket.on("error", () => {});
      resolve(socket);
    };
    const timer = setTimeout(() => fail(`${options.timeoutMs / 1000} 秒没连上`, "ETIMEDOUT"), options.timeoutMs);
    const onError = (error: NodeJS.ErrnoException) => fail(error.message, error.code);
    /** Hub 那一跳：`raw` 是已经 CONNECT 好的代理连接，没有就直连。 */
    const hubLeg = (raw: Socket | null) => {
      stage = "hub";
      if (raw && !secure) return done(raw);
      const socket = secure
        ? tls.connect({ ...(raw ? { socket: raw } : { host, port }), servername: net.isIP(host) ? undefined : host, ca: options.ca ?? hubTrustedCa(), ALPNProtocols: ["http/1.1"] })
        : net.connect({ host, port });
      current = socket;
      socket.once("error", onError);
      socket.once(secure ? "secureConnect" : "connect", () => {
        socket.off("error", onError);
        done(socket);
      });
    };
    if (!route.proxy) return hubLeg(null);
    const proxy = new URL(route.proxy);
    const overTls = proxy.protocol === "https:";
    const proxyHost = proxy.hostname.replace(/^\[|\]$/g, "");
    const proxyPort = Number(proxy.port) || (overTls ? 443 : 80);
    const leg = overTls
      ? tls.connect({ host: proxyHost, port: proxyPort, servername: net.isIP(proxyHost) ? undefined : proxyHost, ca: hubTrustedCa() })
      : net.connect({ host: proxyHost, port: proxyPort });
    current = leg;
    leg.once("error", onError);
    leg.once(overTls ? "secureConnect" : "connect", () => {
      const authority = `${net.isIP(host) === 6 ? `[${host}]` : host}:${port}`;
      leg.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${route.authorization ? `Proxy-Authorization: ${route.authorization}\r\n` : ""}\r\n`);
    });
    let head = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) {
        if (head.length > 16 * 1024) fail("代理的答复头太长", "PROXY_REFUSED");
        return;
      }
      leg.off("data", onData);
      const statusLine = head.subarray(0, head.indexOf("\r\n")).toString("latin1");
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(statusLine)?.[1] ?? 0);
      if (status < 200 || status > 299) return fail(statusLine.slice(0, 200) || "代理的答复看不懂", status === 407 ? "PROXY_AUTH" : "PROXY_REFUSED");
      const rest = head.subarray(end + 4);
      if (rest.length) leg.unshift(rest);
      leg.off("error", onError);
      if (secure) leg.once("error", onError);
      hubLeg(leg);
    };
    leg.on("data", onData);
  });
}

/**
 * 给 `http.request` 的 `createConnection`：每个请求一条 openHubSocket 拿到的新连接。给了它的请求不经 agent（别再传
 * `agent`），连接失败原样作为请求的 error 抛出。
 */
export function hubConnection(hubUrl: string, options: { ca?: string | Buffer; timeoutMs: number }) {
  return (_options: unknown, ready: (error: Error | null, socket: Duplex) => void): undefined => {
    openHubSocket(hubUrl, options).then((socket) => ready(null, socket), (error: Error) => ready(error, undefined as never));
    return undefined;
  };
}

/** 失败落在哪一类：设置页的标题照它写（证书不受信 / 代理不通 / 连不上）。 */
export function hubNetFailure(error: unknown): HubNetFailureKind {
  const failure = error instanceof HubNetError ? error : null;
  const code = failure?.code ?? (error as NodeJS.ErrnoException)?.code;
  if (isCertCode(code)) return "cert";
  if (failure?.stage === "proxy") return "proxy";
  return "network";
}

/** 给人看的那句。证书和代理的问题要写清是哪一种、怎么办，不能笼统说「连不上」。 */
export function describeHubNetError(error: unknown): string {
  const failure = error instanceof HubNetError ? error : null;
  const code = failure?.code ?? (error as NodeJS.ErrnoException)?.code;
  const message = (error as Error)?.message ?? String(error);
  const via = failure?.proxy ? `（经代理 ${failure.proxy}）` : "";
  if (isCertCode(code)) {
    const hint = failure?.proxy
      ? "多半是代理解密了 HTTPS、换上了它自己的证书：把它的根证书装进系统证书库（Windows：受信任的根证书颁发机构）"
      : "Hub 的证书没通过校验：换成公认 CA 签的证书，或把签发它的根证书装进系统证书库";
    return `证书不受信（${code}）${via}：${hint}。原文：${message}`;
  }
  if (code === "PROXY_BLOCKED") return message;
  if (code === "PROXY_AUTH") return `代理 ${failure?.proxy} 要求认证（${message}）：Navi 只会基本认证，把用户名和密码写进代理地址（HTTPS_PROXY=http://用户名:密码@主机:端口）；NTLM、Kerberos 这类集成认证不支持`;
  if (code === "PROXY_REFUSED") return `代理 ${failure?.proxy} 不放行到 Hub 的连接（${message}）`;
  if (failure?.stage === "proxy") return `连不上代理 ${failure.proxy}（${code ?? "出错"}）：${message}`;
  if (code === "ECONNREFUSED") return `连不上 Hub（对方拒绝连接）${via}：${message}`;
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return `Hub 的域名解析不出来：${message}`;
  if (code === "ETIMEDOUT") return `连 Hub 超时${via}：${message}`;
  return `${message}${via}`;
}
