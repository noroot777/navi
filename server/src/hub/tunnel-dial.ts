// 本机这一头拨隧道的那一下（docs/hub.md 4.1）：握手、拿到升级好的 socket、交给本机的 HTTP/2 server。
//
// 放在这里而不是本机连接器里，是因为握手的两半（这里签、tunnel-registry.ts 验）得是同一份协议。重连、
// 退避、网卡变化、睡眠检测这些「怎么一直连着」的事归本机连接器（hub-local/connector.ts），它在这一层上面绕圈。
import http from "node:http";
import type { Http2Server, Http2Session } from "node:http2";
import type { Socket } from "node:net";
import {
  HUB_TUNNEL_HEADERS, HUB_TUNNEL_PATH, HUB_TUNNEL_PROTOCOL, HUB_TUNNEL_WS_PATH, hubTunnelCanonical, type HubTunnelAccount,
} from "@navi/shared/hub";
import { hubConnection, HubNetError } from "./outbound.js";
import { acceptKeyFor, newClientKey, plainDuplex, wsDuplex } from "./ws-frames.js";
import { newNonce } from "../handoff-identity.js";

export type TunnelTransport = "upgrade" | "ws";

export type DialInput = {
  /** 往哪拨，通常就是 Hub 的公网地址 `https://navi.example.com`。 */
  hubUrl: string;
  /**
   * 签名里写的 Hub 主机名，缺省是 `hubUrl` 的 host。Hub 只认它自己配置的公网主机名（tunnel-registry.ts），
   * 所以只有拨的地址和公网地址不是同一个时才要另给（经一层透明的中间层拨号，比如回归里那层只放行
   * WebSocket 的代理）。
   */
  hubHost?: string;
  transport: TunnelTransport;
  /** 本机 ed25519 公钥（SPKI DER 的 base64）和用它的私钥签一段文字的办法。 */
  publicKey: string;
  sign(canonical: string): string;
  version: string;
  webHash: string;
  /** 自签证书的 Hub（测试、内网）要给 CA。 */
  ca?: string | Buffer;
  timeoutMs?: number;
};

/**
 * 拨号失败（Hub 答了，但没升级）。`fallback`：多半是中间那一层不放行这种升级（400/404/426/502…），换 WebSocket 试；
 * `refused`：401，身份问题，换通道也没用（绑定已失效，`message` 是 Hub 给的原因原文）。连都没连上（证书、代理、
 * 网络）抛的是 outbound.ts 的 HubNetError，本机设置页据此把「证书不受信」「代理不通」「连不上」分开说。
 */
export class TunnelDialError extends Error {
  constructor(message: string, readonly fallback: boolean, readonly refused: boolean) {
    super(message);
  }
}

export type DialedTunnel = { socket: Socket; head: Buffer; transport: TunnelTransport; account: HubTunnelAccount | null };

export function dialHubTunnel(input: DialInput): Promise<DialedTunnel> {
  const hub = new URL(input.hubUrl);
  const ts = String(Date.now());
  const nonce = newNonce();
  const signature = input.sign(hubTunnelCanonical({ hubHost: input.hubHost ?? hub.host, ts, nonce, version: input.version, webHash: input.webHash }));
  const wsKey = newClientKey();
  const ws = input.transport === "ws";
  const headers: Record<string, string> = {
    connection: "Upgrade",
    upgrade: ws ? "websocket" : HUB_TUNNEL_PROTOCOL,
    [HUB_TUNNEL_HEADERS.machine]: input.publicKey,
    [HUB_TUNNEL_HEADERS.ts]: ts,
    [HUB_TUNNEL_HEADERS.nonce]: nonce,
    [HUB_TUNNEL_HEADERS.signature]: signature,
    [HUB_TUNNEL_HEADERS.version]: input.version,
    [HUB_TUNNEL_HEADERS.webHash]: input.webHash,
    ...(ws ? { "sec-websocket-key": wsKey, "sec-websocket-version": "13" } : {}),
  };
  const timeoutMs = input.timeoutMs ?? 10_000;
  return new Promise((resolve, reject) => {
    // 连接（直连或经代理 CONNECT、TLS）由 outbound.ts 给，这里只在上面发升级请求。没传 agent：给了 createConnection 时
    // http 客户端不经 agent，每次一条新连接。
    const req = http.request({
      host: hub.hostname,
      createConnection: hubConnection(input.hubUrl, { ca: input.ca, timeoutMs }),
      method: "GET",
      path: ws ? HUB_TUNNEL_WS_PATH : HUB_TUNNEL_PATH,
      headers: { host: hub.host, ...headers },
      timeout: timeoutMs,
    });
    req.on("upgrade", (res, socket: Socket, head: Buffer) => {
      req.setTimeout(0);
      socket.setTimeout(0);
      if (ws && res.headers["sec-websocket-accept"] !== acceptKeyFor(wsKey)) {
        socket.destroy();
        reject(new TunnelDialError("WebSocket 握手应答对不上", true, false));
        return;
      }
      if (!ws && String(res.headers.upgrade).toLowerCase() !== HUB_TUNNEL_PROTOCOL) {
        socket.destroy();
        reject(new TunnelDialError(`对端升级成了 ${res.headers.upgrade}`, true, false));
        return;
      }
      resolve({ socket, head, transport: input.transport, account: parseAccount(res.headers[HUB_TUNNEL_HEADERS.account]) });
    });
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8").slice(0, 300);
        reject(new TunnelDialError(`HTTP ${res.statusCode} ${text}`, res.statusCode !== 401, res.statusCode === 401));
      });
    });
    req.on("timeout", () => req.destroy(new HubNetError(`${timeoutMs / 1000} 秒没等到 Hub 的答复`, "ETIMEDOUT", null, "hub")));
    req.on("error", (error: NodeJS.ErrnoException) => reject(error instanceof HubNetError ? error : new HubNetError(error.message, error.code, null, "hub")));
    req.end();
  });
}

function parseAccount(raw: string | string[] | undefined): HubTunnelAccount | null {
  if (typeof raw !== "string") return null;
  try {
    return JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as HubTunnelAccount;
  } catch {
    return null;
  }
}

/** 把拨通的 socket 交给本机的 HTTP/2 server，回这条会话。 */
export function serveTunnel(server: Http2Server, tunnel: DialedTunnel): Http2Session {
  tunnel.socket.setNoDelay(true);
  tunnel.socket.setKeepAlive(true, 15_000);
  const stream = tunnel.transport === "ws" ? wsDuplex(tunnel.socket, { mask: true, head: tunnel.head }) : plainDuplex(tunnel.socket, tunnel.head);
  let session: Http2Session | undefined;
  const onSession = (s: Http2Session) => { session = s; };
  server.once("session", onSession);
  server.emit("connection", stream);
  server.off("session", onSession);
  if (!session) {
    stream.destroy();
    throw new Error("HTTP/2 会话没建起来");
  }
  return session;
}
