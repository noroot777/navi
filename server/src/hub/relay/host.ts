// 推送中转的域名（docs/hub.md 17.6）：`push.<主域名>` 上只有给手机和别的 Hub 用的那四条接口，全是 POST；别的路径一律 404。
//
// 按 Host 分流，在 Hub 所有别的处理之前（boot-hub.ts 的 outer 和 upgrades），做法同预览域名（preview-host.ts）：登录页、`/api`、
// 转给电脑的接口、隧道握手在这个域名上都不存在。开关没开也照样分走，只是每条都答没开。
import type { Context, Hono } from "hono";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { RELAY_CONFIRM_PATH, RELAY_HUB_PATH, RELAY_PHONES_PATH, RELAY_REVOKE_PATH, relayHostOf } from "@navi/shared/push-relay";
import { peerAddress } from "../../auth/remote-access.js";
import { isLoopbackAddress } from "../../dir-picker.js";
import { hostnameOf } from "../preview-host.js";
import type { ApnsClient } from "../push/apns.js";
import { quietLog, RateWindow } from "../push/rate-window.js";
import { readCapped } from "../read-capped.js";
import { RelayPhones } from "./phones.js";
import { Refused } from "./replies.js";
import { RelaySender } from "./sender.js";

/** 最长的是一条封好的通知，不到 6KB。 */
const MAX_BODY_BYTES = 16 * 1024;
const SOURCE_REQUESTS = { max: 600, windowMs: 60_000 };

/** 从哪个地址来的，限频用。前面有自己的 nginx 时它盖上真实地址；IPv6 按 /64 算一家。 */
function sourceOf(c: Context): string {
  const peer = peerAddress(c);
  const address = (isLoopbackAddress(peer) ? c.req.header("x-forwarded-for")?.split(",").at(-1)?.trim() : null) || peer;
  if (!address.includes(":")) return address;
  try {
    // 借 URL 把缩写的地方归一；`::` 补齐以后取前四段。
    const [head = "", tail] = new URL(`http://[${address.replace(/%.*$/, "")}]`).hostname.slice(1, -1).split("::");
    const [left, right] = [head, tail ?? ""].map((part) => part.split(":").filter(Boolean)) as [string[], string[]];
    return [...left, ...Array<string>(tail === undefined ? 0 : 8 - left.length - right.length).fill("0"), ...right].slice(0, 4).join(":");
  } catch {
    return address;
  }
}

export class RelayHost {
  private readonly host: string | null;
  private readonly sources = new RateWindow(SOURCE_REQUESTS);
  private readonly log = quietLog("推送中转");
  private readonly calls: Record<string, (body: Record<string, unknown>, source: string) => Promise<object | void>>;

  /** `mainUrl`：Hub 自己的公网地址。 */
  constructor(apns: ApnsClient, mainUrl: string) {
    this.host = relayHostOf(mainUrl);
    const phones = new RelayPhones(apns, this.log);
    const sender = new RelaySender(apns, this.host ?? "", this.log);
    this.calls = {
      [RELAY_PHONES_PATH]: (body, source) => phones.register(body, source),
      [RELAY_CONFIRM_PATH]: (body) => phones.confirm(body),
      [RELAY_REVOKE_PATH]: (body) => phones.revoke(body),
      [RELAY_HUB_PATH]: (body) => sender.handle(body),
    };
  }

  private owns(host: string | undefined): boolean {
    return this.host !== null && hostnameOf(host) === this.host;
  }

  mount(app: Hono): void {
    app.use("*", (c, next) => this.owns(c.req.header("host")) ? this.serve(c) : next());
  }

  private async serve(c: Context): Promise<Response> {
    c.header("cache-control", "no-store");
    c.header("x-content-type-options", "nosniff");
    const path = new URL(c.req.url).pathname;
    const call = Object.hasOwn(this.calls, path) ? this.calls[path] : undefined;
    if (!call || c.req.method !== "POST") return c.text("这个域名只用来转发手机通知。", 404);
    try {
      const source = sourceOf(c);
      if (!this.sources.take(source)) throw new Refused("limited", { retryAfter: this.sources.retryAfter(source) });
      const raw = await readCapped(c.req.raw, MAX_BODY_BYTES);
      if (!raw) throw new Refused("invalid", { error: "请求太大了" });
      let body: unknown = null;
      try { body = JSON.parse(raw.toString("utf8")); } catch { /* 按缺字段答 */ }
      const result = await call(typeof body === "object" && body !== null && !Array.isArray(body) ? body as Record<string, unknown> : {}, source);
      return c.json(result ?? { ok: true });
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      return c.json(error.body, error.status as 400);
    }
  }

  /** `server.on('upgrade')` 的处理：这个域名上没有要升级的。不是发到这里的回 false。 */
  handleUpgrade(req: IncomingMessage, socket: Socket): boolean {
    if (!this.owns(req.headers.host)) return false;
    socket.on("error", () => socket.destroy());
    socket.end("HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n");
    return true;
  }
}
