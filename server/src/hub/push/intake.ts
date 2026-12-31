// 本机交来的通知（docs/hub.md 17.1）：`POST /_hub/notify`。
//
// 不过身份闸（同 `/_hub/bind`、`/_hub/unbind`），凭据在这里验：绑定时那把机器公钥的签名、时间戳、一次性数。通知发给谁只看
// 验过签的这台机器此刻绑在谁名下，请求里没有账号这一项。
//
// 每一道都有上限，一台出问题的电脑拖不垮这里：正文大小、每台机器的请求数、每个账号的通知数、排队条数（store.ts）。超了
// 频率的照样答收到了、只是不发 —— 让本机重试只会更堵。
import { createHash } from "node:crypto";
import type { Hono } from "hono";
import {
  HUB_NOTICE_BATCH, HUB_NOTICE_TTL_MS, HUB_NOTIFY_PATH, hubNotifyCanonical,
  type HubNotice, type HubNotifyRequest, type HubNotifyResult, type HubNotifyUnbound,
} from "@navi/shared/hub-push";
import { instanceConfig } from "../../auth/mode.js";
import { fingerprintOf, verifyWithPeerKey } from "../../handoff-identity.js";
import { activeBindingOf } from "../bindings.js";
import { readCapped } from "../read-capped.js";
import type { PushDispatcher } from "./dispatcher.js";
import { readPushKey } from "./key.js";
import { claimNonce, enqueueNotices, liveDevicesOf } from "./store.js";

const MAX_BODY_BYTES = 128 * 1024;
const TS_WINDOW_MS = 2 * 60_000;
/** 手机不在线时，苹果从事情发生起替它留多久。 */
const APNS_TTL_MS = 4 * 60 * 60_000;
const MACHINE_REQUESTS = { max: 120, windowMs: 60_000 };
const USER_NOTICES = { max: 60, windowMs: 10 * 60_000 };

/** 滑动窗口计数，只在内存里：重启后从头数。 */
export class RateWindow {
  private readonly hits = new Map<string, number[]>();
  constructor(private readonly limit: { max: number; windowMs: number }) {}

  /** 还在限额里就占一次。 */
  take(key: string): boolean {
    const since = Date.now() - this.limit.windowMs;
    for (const [other, times] of this.hits) if (times.at(-1)! <= since) this.hits.delete(other);
    const recent = (this.hits.get(key) ?? []).filter((at) => at > since);
    const ok = recent.length < this.limit.max;
    if (ok) recent.push(Date.now());
    if (recent.length) this.hits.set(key, recent);
    return ok;
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max;

function noticeOf(raw: unknown): HubNotice | null {
  if (!isObject(raw)) return null;
  const { id, at, taskId, projectId, kind, title, subtitle, body } = raw;
  if (typeof id !== "string" || !/^[\w-]{8,64}$/.test(id) || typeof at !== "string" || !Number.isFinite(Date.parse(at))) return null;
  if (typeof taskId !== "string" || !/^[\w-]{1,64}$/.test(taskId) || typeof projectId !== "string" || !/^[\w-]{1,64}$/.test(projectId)) return null;
  // 种类只看形状：新本机可能有这台 Hub 还不认识的，照样转给手机。
  if (typeof kind !== "string" || !/^[a-z_]{1,40}$/.test(kind) || !isText(title, 2_000) || !isText(subtitle, 2_000) || !isText(body, 8_000)) return null;
  return { id, at, taskId, projectId, kind: kind as HubNotice["kind"], title, subtitle, body };
}

export function mountPushIntake(app: Hono, dispatcher: PushDispatcher): void {
  const machineRequests = new RateWindow(MACHINE_REQUESTS);
  const userNotices = new RateWindow(USER_NOTICES);
  const complained = new RateWindow({ max: 1, windowMs: 10 * 60_000 });

  app.post(HUB_NOTIFY_PATH, async (c) => {
    const raw = await readCapped(c.req.raw, MAX_BODY_BYTES);
    if (!raw) return c.json({ error: "通知太大了" }, 413);
    let parsed: unknown = null;
    try { parsed = JSON.parse(raw.toString("utf8")); } catch { /* 下面按缺字段答 */ }
    const { publicKey, bindingId = null, ts, nonce, payload, signature } = (isObject(parsed) ? parsed : {}) as Partial<HubNotifyRequest>;
    if (typeof publicKey !== "string" || !(bindingId === null || typeof bindingId === "string") || typeof ts !== "number" || !Number.isFinite(ts)
      || typeof nonce !== "string" || !/^[\w+/=-]{8,128}$/.test(nonce) || typeof payload !== "string" || typeof signature !== "string") {
      return c.json({ error: "通知请求缺字段：要 publicKey、bindingId、ts、nonce、payload、signature" }, 400);
    }
    if (Math.abs(Date.now() - ts) > TS_WINDOW_MS) return c.json({ error: "时间戳超出窗口：两台机器的时钟差太多了" }, 400);
    const { hubPublicUrl } = await instanceConfig();
    if (!hubPublicUrl) return c.json({ error: "这台 Hub 的库里没有公网地址（hubPublicUrl），签名没法核对" }, 503);
    const fingerprint = fingerprintOf(publicKey);
    const canonical = hubNotifyCanonical({
      hubHost: new URL(hubPublicUrl).host, ts, nonce, fingerprint, bindingId, payloadHash: createHash("sha256").update(payload).digest("hex"),
    });
    if (!verifyWithPeerKey(publicKey, canonical, signature)) return c.json({ error: "签名验不过（签的 Hub 地址对不上，或者不是这把私钥签的）" }, 401);
    const binding = await activeBindingOf(fingerprint);
    if (!binding || (bindingId !== null && binding.id !== bindingId)) {
      const unbound: HubNotifyUnbound = { error: "这台电脑没有绑在这台 Hub 上，或者账号停用了", notify: "unbound" };
      return c.json(unbound, 403);
    }
    if (!machineRequests.take(fingerprint)) return c.json({ error: "这台电脑交通知交得太勤了" }, 429);
    if (!(await claimNonce(fingerprint, nonce))) return c.json({ error: "这个请求已经收过了" }, 409);

    let notices: (HubNotice | null)[];
    try {
      const list = (JSON.parse(payload) as { notices?: unknown } | null)?.notices;
      if (!Array.isArray(list) || list.length > HUB_NOTICE_BATCH) throw new Error();
      notices = list.map(noticeOf);
    } catch {
      return c.json({ error: `payload 要是 { notices: [...] }，一次最多 ${HUB_NOTICE_BATCH} 条` }, 400);
    }
    const devices = readPushKey().kind === "ok" ? await liveDevicesOf(binding.userId) : [];
    // 读不懂的那条单独略过，不连累同一批别的，也不让本机一直重送它。
    const usable = notices.filter((one) => one !== null);
    if (usable.length && devices.length) {
      const now = Date.now();
      const rows = usable.map((notice) => {
        // 本机时钟可以快一点：发生时刻最晚按现在算。
        const at = Math.min(Date.parse(notice.at), now);
        return { notice, expiresAt: at + APNS_TTL_MS, late: now - at > HUB_NOTICE_TTL_MS };
      });
      const { queued, dropped } = await enqueueNotices({
        fingerprint, bindingId: binding.id, userId: binding.userId, devices, notices: rows, allow: () => userNotices.take(binding.userId),
      });
      if (dropped && complained.take(binding.userId)) {
        console.warn(`[navi] Hub 推送：账号 ${binding.userName} 的通知太多，超出的不发（10 分钟内不再重复这一句）`);
      }
      if (queued) dispatcher.kick();
    }
    const result: HubNotifyResult = { ok: true, wanted: devices.length > 0 };
    return c.json(result);
  });
}
