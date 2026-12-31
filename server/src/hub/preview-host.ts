// 预览域名（docs/hub.md 第 13 节）：`preview.<域名>` 上只有 `/preview/<任务>/<token>/<服务>/…`，按 token 里写的机器标识
// 归到那台本机，经隧道转过去；别的路径一律 404。这个域名没有登录：凭 token 访问，token 有没有效由本机判。
//
// 按请求的 Host 分流，在 Hub 所有别的处理之前（boot-hub.ts 的 outer 和 upgrades），所以 `/api`、登录、Hub 的页面、
// 隧道握手在这个域名上都不存在；反过来主域名上没有 `/preview`（route-split.ts）。
//
// 撤销：转发用的隧道每次取用都复核绑定、撤销时整条会话当场关掉（tunnel-registry.ts），预览的响应和 WebSocket 是那条
// 会话上的流，跟着断。这里另管一件：预览域名被清掉或换掉时，已经开着的也要断（SWEEP_MS）。
import http2, { type ClientHttp2Stream, type IncomingHttpHeaders as Http2Headers } from "node:http2";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import type { Hono } from "hono";
import { parsePreviewPath, type PreviewPath } from "../preview-token.js";
import { activeBindingByMachine } from "./bindings.js";
import { forwardToTunnel, tunnelRequestHeaders } from "./forward.js";
import { guardPreviewResponse, previewRequestHeaders, previewSafety } from "./preview-guard.js";
import { hubPreviewUrl } from "./settings.js";
import type { TunnelEntry, TunnelRegistry } from "./tunnel-registry.js";
import { acceptKeyFor } from "./ws-frames.js";

const { NGHTTP2_CANCEL } = http2.constants;
const SWEEP_MS = 2_000;
const CONNECT_TIMEOUT_MS = 15_000;
/** 本机说完了，等浏览器那头收线多久。 */
const LINGER_MS = 5_000;

export function hostnameOf(host: string | undefined): string | null {
  try {
    return host ? new URL(`http://${host}`).hostname.replace(/\.$/, "").toLowerCase() : null;
  } catch {
    return null;
  }
}

const GONE = "预览不存在、已过期或无权访问，请从任务重新打开。";
const OFFLINE = "跑这个预览的那台电脑不在线。在那台电脑上打开 Navi，等它连回来再刷新。";
/** 不带凭证的几个地址，见 serve 里的 `refuse`。 */
const AWAY: Record<string, readonly [number, string]> = {
  "/gone": [404, GONE],
  "/offline": [503, "跑这个预览的那台电脑连不上。在那台电脑上打开 Navi，等它连回来，再从任务里重新打开预览。"],
};

/** 浏览器在顶层开一个页面。老浏览器不发 `Sec-Fetch-*`，分不清是不是 iframe，也算。 */
export const opensPage = ({ headers }: Request): boolean =>
  (headers.get("sec-fetch-dest") ?? (headers.get("upgrade-insecure-requests") === "1" ? "document" : "")) === "document";

export class PreviewHost {
  private readonly live = new Map<ClientHttp2Stream, string>();
  private sweep: ReturnType<typeof setInterval> | null = null;

  /** `mainUrl`：Hub 自己的公网地址。 */
  constructor(private readonly registry: TunnelRegistry, private readonly mainUrl: string) {}

  /** 这个 Host 是不是预览域名：是就回它的源，不是（含没配）回 null。主域名不用查库。 */
  private async originFor(host: string | undefined): Promise<string | null> {
    const asked = hostnameOf(host);
    if (!asked || asked === hostnameOf(new URL(this.mainUrl).host)) return null;
    const origin = await hubPreviewUrl();
    return origin && hostnameOf(new URL(origin).host) === asked ? origin : null;
  }

  mount(app: Hono): void {
    app.use("*", async (c, next) => {
      const origin = await this.originFor(c.req.header("host"));
      if (origin) return this.serve(c.req.raw, origin);
      // 预览域名和主域名通常同站，SameSite 在两者之间不起作用。预览页本来就在不透明源里（发来的不算同站），
      // 这里再拒一道：同站的别的域名不能带着登录状态读写主域名的接口。页面跳转除外。
      if (c.req.path.startsWith("/api/") && c.req.header("sec-fetch-site")?.toLowerCase() === "same-site" && c.req.header("sec-fetch-dest") !== "document") {
        return c.json({ error: "这个接口只接受 Hub 自己的页面发起的请求" }, 403);
      }
      return next();
    });
  }

  private async serve(request: Request, origin: string): Promise<Response> {
    const url = new URL(request.url);
    const path = parsePreviewPath(url.pathname);
    const say = (status: number, text: string): Response =>
      new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8", ...previewSafety(origin, path?.taskId ?? null) } });
    const away = AWAY[url.pathname];
    if (away) return say(...away);
    if (!url.pathname.startsWith("/preview/")) return say(404, "这个域名只用来打开任务预览。");
    const headers = path && previewRequestHeaders(request.headers, path, origin);
    // Hub 自己回的每一页都会让地址原样留在地址栏里，而这个地址可能写着内容 token（页面里的链接、表单），平时由本机换掉
    // （preview-access.ts 顶部）。带着认领暗号的一定是地址栏那个 token，原样留着，连回来刷新就好；不带的分不清，就把人带到
    // 一个没有凭证的地址上。
    const refuse = (to: "/gone" | "/offline", status: number, text: string): Response => opensPage(request) && !headers?.cookie
      ? new Response(null, { status: 303, headers: { ...previewSafety(origin, path?.taskId ?? null), location: origin + to } })
      : say(status, text);
    if (!headers || !path.machine) return refuse("/gone", 404, GONE);
    const entry = await this.tunnelOf(path);
    if (entry === "unknown") return refuse("/gone", 404, GONE);
    if (!entry) return refuse("/offline", 503, OFFLINE);
    return forwardToTunnel(entry, request, {
      path: url.pathname + url.search,
      headers,
      guard: (raw) => guardPreviewResponse(raw, path, origin),
      failed: () => refuse("/offline", 502, "转到跑这个预览的那台电脑时连接断了，刷新再试一次。"),
      opened: (stream) => this.track(stream, origin),
    });
  }

  private async tunnelOf(path: PreviewPath): Promise<TunnelEntry | null | "unknown"> {
    const binding = path.machine && await activeBindingByMachine(path.machine);
    return binding ? this.registry.online(binding.userId, binding.fingerprint) : "unknown";
  }

  private track(stream: ClientHttp2Stream, origin: string): void {
    this.live.set(stream, origin);
    stream.once("close", () => this.live.delete(stream));
    this.sweep ??= setInterval(() => void this.dropStale().catch((error) => console.error("[navi] Hub：复核预览连接出错:", error)), SWEEP_MS).unref();
  }

  private async dropStale(): Promise<void> {
    const origin = this.live.size ? await hubPreviewUrl() : "";
    for (const [stream, opened] of this.live) if (opened !== origin) stream.close(NGHTTP2_CANCEL);
    if (!this.live.size && this.sweep) {
      clearInterval(this.sweep);
      this.sweep = null;
    }
  }

  /** `server.on('upgrade')` 的处理。不是发到预览域名的回 false，交给别人。 */
  async handleUpgrade(req: IncomingMessage, socket: Socket, head: Buffer): Promise<boolean> {
    const origin = await this.originFor(req.headers.host);
    if (!origin) return false;
    socket.on("error", () => socket.destroy());
    const refuse = (status: number): void => void socket.end(`HTTP/1.1 ${status} ${status === 404 ? "Not Found" : status === 403 ? "Forbidden" : "Bad Gateway"}\r\nconnection: close\r\n\r\n`);
    const url = new URL(req.url ?? "/", origin);
    const path = parsePreviewPath(url.pathname);
    const key = req.headers["sec-websocket-key"];
    if (!path?.machine || !key || String(req.headers.upgrade).toLowerCase() !== "websocket") { refuse(404); return true; }
    const from = req.headers.origin;
    if (from && from !== "null" && from !== origin) { refuse(403); return true; }
    const entry = await this.tunnelOf(path);
    if (entry === "unknown") { refuse(404); return true; }
    if (!entry || !(await entry.previewable)) { refuse(502); return true; }
    if (socket.destroyed) return true;
    this.relay(entry, { req, socket, head, key, path, target: url.pathname + url.search, origin, refuse });
    return true;
  }

  /** 在隧道上开一条扩展 CONNECT（RFC 8441），两头对接（13.6）。 */
  private relay(entry: TunnelEntry, input: {
    req: IncomingMessage; socket: Socket; head: Buffer; key: string; path: PreviewPath; target: string; origin: string; refuse(status: number): void;
  }): void {
    const { req, socket, head, refuse } = input;
    entry.suspect();
    const incoming = new Headers();
    for (const [name, value] of Object.entries(req.headers)) if (value !== undefined && name !== "sec-websocket-key") incoming.set(name, [value].flat().join(", "));
    let stream: ClientHttp2Stream;
    try {
      stream = entry.session.request({
        ...tunnelRequestHeaders(entry, "CONNECT", input.target, previewRequestHeaders(incoming, input.path, input.origin)),
        ":protocol": "websocket",
      }, { endStream: false });
    } catch {
      refuse(502);
      return;
    }
    this.track(stream, input.origin);
    const deadline = setTimeout(() => stream.close(NGHTTP2_CANCEL), CONNECT_TIMEOUT_MS);
    let open = false;
    stream.on("error", () => { /* close 跟着就来 */ });
    stream.once("close", () => {
      clearTimeout(deadline);
      if (!open) refuse(502);
      // 本机好好说完的（pipe 已经替它收了线）给浏览器一点时间收尾；半路断的（撤销、掉线）当场断。
      else if (stream.readableEnded && !stream.rstCode) setTimeout(() => socket.destroy(), LINGER_MS).unref();
      else socket.destroy();
    });
    socket.once("close", () => { if (!stream.closed) stream.close(NGHTTP2_CANCEL); });
    stream.once("response", (headers: Http2Headers) => {
      clearTimeout(deadline);
      entry.alive();
      const status = Number(headers[":status"]);
      if (status !== 200) {
        open = true;
        refuse(status === 403 || status === 404 ? status : 502);
        stream.close(NGHTTP2_CANCEL);
        return;
      }
      open = true;
      const agreed = ["sec-websocket-protocol", "sec-websocket-extensions"]
        .map((name) => [name, headers[name]] as const)
        .filter(([, value]) => typeof value === "string" && /^[\x20-\x7e]+$/.test(value))
        .map(([name, value]) => `${name}: ${String(value)}\r\n`).join("");
      socket.setNoDelay(true);
      socket.setTimeout(0);
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${acceptKeyFor(input.key)}\r\n${agreed}\r\n`);
      if (head.length) stream.write(head);
      socket.pipe(stream).pipe(socket);
    });
  }
}
