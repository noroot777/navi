// 预览的 WebSocket（热更新、应用自己的长连接）。来路有两条，判的是同一件事、接上游的是同一段（relayUpgrade）：
//  · 直接打到本机的 HTTP/1.1 升级（attachPreviewUpgrades）；
//  · 经 Hub 隧道来的：HTTP/2 扩展 CONNECT（RFC 8441），由连接器从隧道那台 http2 server 上转进来
//    （previewConnectViaHub，docs/hub.md 13.6）。那一跳没有 Sec-WebSocket-Key，握手由 Hub 和本机各算各的，帧原样透传。
//
// 路由、凭证、罐子、请求头的规矩都在 preview-proxy.ts 和 preview-access.ts，这里只管接线和断线。
import { randomBytes } from "node:crypto";
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server } from "node:http";
import http2, { type Http2ServerRequest } from "node:http2";
import { request as httpsRequest } from "node:https";
import type { Duplex } from "node:stream";
import { HUB_FORWARD_HEADERS } from "@navi/shared/hub";
import { readHeader } from "@navi/shared/http-headers";
import { forwardedFor, originOfIncoming } from "./auth/remote-access.js";
import type { HubPrincipal } from "./hub-local/principal.js";
import { addressedElsewhere, INSTANCE_HEADER } from "./instance-binding.js";
import { canUsePreview, holdPreviewChannel } from "./preview-access.js";
import { forwardedHeaders, httpAgent, httpsAgent, loopback, targetOf } from "./preview-proxy.js";
import { hubPreviewOriginOf } from "./preview-token.js";

/** 发起升级的那一头。`stream` 是升级之后收发字节的那条。 */
interface UpgradeClient {
  stream: Duplex;
  /** 随握手一起到的第一段字节。 */
  head: Buffer;
  /** 上游答应了。 */
  accept(response: IncomingMessage): void;
  refuse(status: 403 | 502): void;
  /** 上游说完了，把已经收到的送完再收线。 */
  finish(): void;
}

async function relayUpgrade(
  request: { url: URL; headers: IncomingHttpHeaders; originMatches: boolean; hub: HubPrincipal | undefined; clientAddress: string | null },
  client: UpgradeClient,
): Promise<void> {
  const { stream } = client;
  const { pathname, search } = request.url;
  const target = targetOf(pathname, request.hub);
  if (!target || !request.originMatches || !(await canUsePreview(target.grant))) return client.refuse(403);
  const hostname = await loopback(target.port);
  if (!targetOf(pathname, request.hub)) { stream.destroy(); return; }
  // 上面几次等待里客户端已经走了：它的 close 早发过，下面登记的收尾等不到第二次。
  if (stream.destroyed) return;
  // 罐子只跟着内容 token 走：页面里的 WebSocket 地址是我们改写过的，走的就是内容那条道；
  // 拿地址栏那串来连的，配一个空罐子（升级请求带不回认领 cookie，验不了它是谁）。
  const headers = forwardedHeaders(
    request.headers, target.lane === "content" ? target.ownApi?.jar ?? target.grant.jar : new Map(), target.path, request.clientAddress,
  );
  headers.host = `localhost:${target.port}`;
  headers.origin = `${target.protocol}//localhost:${target.port}`;
  headers.connection = "Upgrade"; headers.upgrade = "websocket";
  const secure = target.protocol === "https:";
  const upstream = (secure ? httpsRequest : httpRequest)({ hostname, port: target.port, path: target.path + search, method: "GET", headers, agent: secure ? httpsAgent : httpAgent });
  upstream.once("upgrade", (response, remote, remoteHead) => {
    remote.setTimeout(0);
    client.accept(response);
    if (remoteHead.length) stream.write(remoteHead);
    if (client.head.length) remote.write(client.head);
    stream.pipe(remote).pipe(stream);
    stream.on("error", () => remote.destroy()); remote.on("error", () => stream.destroy());
    stream.on("close", () => remote.destroy()); remote.on("close", () => client.finish());
  });
  upstream.on("error", () => stream.destroy());
  upstream.on("response", (res) => { res.resume(); client.refuse(502); });
  upstream.setTimeout(10_000, () => upstream.destroy());
  stream.once("close", () => upstream.destroy());
  // 升级完的连接是建连接那一刻核过就一直通着的：登记在凭证名下，凭证一没连同上游那一头一起断
  // （客户端这头一关，上面几行会把上游带走）。
  stream.once("close", holdPreviewChannel(target.grant, () => stream.destroy()));
  upstream.end();
}

const PASSED_BACK = ["sec-websocket-protocol", "sec-websocket-extensions"];

const passedBack = (response: IncomingMessage, names: string[]): [string, string][] =>
  Object.entries(response.headers).filter(([key, value]) => value !== undefined && names.includes(key)).map(([key, value]) => [key, String(value)]);

export function attachPreviewUpgrades(server: Server): void {
  server.on("upgrade", async (incoming, socket, head) => {
    if (!incoming.url?.startsWith("/preview/")) {
      if (server.listenerCount("upgrade") === 1) socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }
    // 升级不经过 Hono 那道 instanceBinding，同一个判据在这里再认一次。
    if (addressedElsewhere(incoming.headers.cookie, readHeader((key) => incoming.headers[key] as string | undefined, INSTANCE_HEADER))) {
      socket.end("HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n");
      return;
    }
    try {
      const origin = incoming.headers.origin;
      let originMatches = !origin || origin === "null";
      try { if (origin && origin !== "null") originMatches = new URL(origin).host === incoming.headers.host; } catch { originMatches = false; }
      await relayUpgrade({
        url: new URL(incoming.url, `http://${incoming.headers.host ?? "localhost"}`),
        headers: incoming.headers, originMatches, hub: undefined, clientAddress: forwardedFor(originOfIncoming(incoming)),
      }, {
        stream: socket,
        head,
        accept(response) {
          const lines = passedBack(response, ["upgrade", "connection", "sec-websocket-accept", ...PASSED_BACK]).map(([k, v]) => `${k}: ${v}`);
          socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join("\r\n")}\r\n\r\n`);
        },
        refuse: (status) => void socket.end(`HTTP/1.1 ${status} ${status === 403 ? "Forbidden" : "Bad Gateway"}\r\nConnection: close\r\n\r\n`),
        finish: () => void socket.destroy(),
      });
    } catch { socket.destroy(); }
  });
}

/** 经 Hub 隧道来的一条扩展 CONNECT。`principal` 是连接器按它来的那条会话认出来的。 */
export async function previewConnectViaHub(incoming: Http2ServerRequest, principal: HubPrincipal): Promise<void> {
  const { stream } = incoming;
  const refuse = (status: number): void => {
    if (stream.destroyed || stream.headersSent) { stream.destroy(); return; }
    stream.respond({ ":status": status }, { endStream: true });
    stream.close();
  };
  stream.on("error", () => stream.destroy());
  try {
    const { origin, ...rest } = incoming.headers;
    const previewOrigin = hubPreviewOriginOf(rest[HUB_FORWARD_HEADERS.previewOrigin] as string | undefined);
    if (rest[":protocol"] !== "websocket" || !previewOrigin) return refuse(404);
    // 伪头是 HTTP/2 这一跳的，不往上游带；`origin` 留着，鉴权头转不转要看它（preview-app-auth.ts）。
    const headers = Object.fromEntries(Object.entries({ ...rest, origin }).filter(([key, value]) => !key.startsWith(":") && value !== undefined)) as IncomingHttpHeaders;
    headers["sec-websocket-key"] = randomBytes(16).toString("base64");
    headers["sec-websocket-version"] ??= "13";
    await relayUpgrade({
      url: new URL(incoming.url, "http://navi-local"), headers, hub: principal, clientAddress: "unknown",
      originMatches: !origin || origin === "null" || origin === previewOrigin,
    }, {
      stream,
      head: Buffer.alloc(0),
      accept: (answer) => stream.respond({ ":status": 200, ...Object.fromEntries(passedBack(answer, PASSED_BACK)) }),
      refuse,
      finish: () => {
        if (stream.destroyed) return;
        if (stream.writableFinished) stream.close(http2.constants.NGHTTP2_NO_ERROR);
        else stream.end(() => stream.close(http2.constants.NGHTTP2_NO_ERROR));
      },
    });
  } catch { refuse(502); }
}
