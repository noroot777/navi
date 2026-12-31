// 手机通知的接口（docs/hub.md 17.2、17.3），都由 Hub 自己处理，电脑不在线也能用：
//  · `/api/hub/push`、`/api/hub/push/devices…`：登录的人登记、注销自己的手机，给自己的手机发测试。令牌和凭证只进不出。
//  · `/api/hub/push/key`：管理员看、换、删苹果的推送密钥。私钥只进不出。
import type { Hono } from "hono";
import { GRANT_RELEASED, type PushStatus } from "@navi/shared/hub-push";
import { getUser } from "../../auth/store.js";
import { localIdentity } from "../../handoff-identity.js";
import { setRelayServing } from "../relay/serving.js";
import { signedIn } from "../routes.js";
import { requireAdmin } from "../web-routes.js";
import type { PushDispatcher } from "./dispatcher.js";
import { jsonBody } from "./json-body.js";
import { clearPushKey, PushKeyError, writePushKey } from "./key.js";
import { keyRejected, pushKeyView } from "./key-health.js";
import { RateWindow } from "./rate-window.js";
import { currentRoute, deviceView, relayRefusal, type PushRoute } from "./route.js";
import { sealKeyOf } from "./seal.js";
import { dropAllJobs, liveDevicesOf, registerDevice, unregisterDevice, type DeviceRow } from "./store.js";

const DEVICE_NAME_MAX = 60;

/** 没准备好的原因。 */
async function trouble(route: PushRoute): Promise<Pick<PushStatus, "reason" | "detail">> {
  if (route.kind === "none") return { reason: "unconfigured", detail: null };
  if (route.kind === "broken") return { reason: "key_rejected", detail: null };
  if (route.kind === "own") return { reason: await keyRejected(route.key) ? "key_rejected" : null, detail: null };
  const detail = await relayRefusal(route.url);
  return { reason: detail === null ? null : "relay_refused", detail };
}

class NotRegistered extends Error {
  constructor(readonly status: 400 | 409, message: string) { super(message); }
}

/** 登记里和「怎么发到它」有关的那几项。只收此刻走的那条路要的：苹果的令牌不发给一台经中转发的 Hub。 */
function addressOf(route: PushRoute, body: Record<string, unknown>): Pick<DeviceRow, "token" | "relay" | "sealKey" | "topic"> {
  const { token, relay, sealKey = null, topic = null } = body;
  if (sealKey !== null && !(typeof sealKey === "string" && sealKeyOf(sealKey))) throw new NotRegistered(400, "sealKey 要是 X25519 公钥（32 字节的 base64）");
  if (topic !== null && !(typeof topic === "string" && /^[A-Za-z0-9.-]{1,155}$/.test(topic))) throw new NotRegistered(400, "topic 要是应用的 bundle id");
  if (relay !== undefined) {
    const { url, grant } = (relay ?? {}) as { url?: unknown; grant?: unknown };
    if (typeof url !== "string" || typeof grant !== "string" || !/^[\w-]{8,64}$/.test(grant) || !sealKey) throw new NotRegistered(400, "经中转登记要给 relay.url、relay.grant 和 sealKey");
    if (route.kind !== "relay" || route.url !== url) throw new NotRegistered(409, "这台 Hub 的通知设置刚刚变了，再试一次");
    return { token: grant, relay: url, sealKey, topic: null };
  }
  if (typeof token !== "string" || !/^(?:[0-9a-fA-F]{2}){32,200}$/.test(token)) throw new NotRegistered(400, "token 要是苹果给的推送令牌（十六进制）");
  if (route.kind === "relay") throw new NotRegistered(409, sealKey ? "这台 Hub 的通知设置刚刚变了，再试一次" : "先把 iPhone 上的 Navi 更新到最新版，再打开通知");
  if (route.kind === "none") throw new NotRegistered(409, "这台 Hub 没有打开手机通知");
  return { token: token.toLowerCase(), relay: null, sealKey, topic };
}

export function mountPushRoutes(api: Hono, dispatcher: PushDispatcher): void {
  const tests = new RateWindow({ max: 6, windowMs: 60_000 });

  api.get("/hub/push", async (c) => {
    const me = signedIn(c);
    if (!me) return c.json({ error: "请先登录" }, 401);
    const route = await currentRoute();
    const { reason, detail } = await trouble(route);
    const status: PushStatus = {
      ready: reason === null, reason, detail, relay: route.kind === "relay" ? { url: route.url, hub: localIdentity().publicKey } : null,
      devices: (await liveDevicesOf(me.userId)).map((row) => deviceView(route, row)),
    };
    return c.json(status);
  });

  api.post("/hub/push/devices", async (c) => {
    const me = signedIn(c);
    if (!me) return c.json({ error: "请先登录" }, 401);
    // 在读正文之前记下此刻是哪一把密钥：正文可以拖着慢慢传，传完时密钥已经重置的不收（store.ts registerDevice）。
    const keyHash = (await getUser(me.userId))?.keyHash ?? null;
    const body = await jsonBody(c);
    const { environment, name, replaces } = body;
    if (environment !== "development" && environment !== "production") return c.json({ error: "environment 只能是 development 或 production" }, 400);
    if (typeof name !== "string" || (replaces !== undefined && typeof replaces !== "string")) return c.json({ error: "要给 name（这部手机叫什么）" }, 400);
    const route = await currentRoute();
    let address: ReturnType<typeof addressOf>;
    try {
      address = addressOf(route, body);
    } catch (error) {
      if (error instanceof NotRegistered) return c.json({ error: error.message }, error.status);
      throw error;
    }
    const row = await registerDevice({
      userId: me.userId, keyHash, ...address, environment,
      name: [...name.replace(/[\s\p{Cc}]+/gu, " ").trim()].slice(0, DEVICE_NAME_MAX).join("") || "iPhone", replaces: replaces || null,
    });
    // 手机见到这个 `code`，就重新向中转要一份。
    if (row === "released") return c.json({ error: "这份登记已经作废，再试一次", code: GRANT_RELEASED }, 409);
    return row ? c.json(deviceView(route, row)) : c.json({ error: "登录已经失效，重新登录后再打开通知" }, 401);
  });

  api.delete("/hub/push/devices/:id", async (c) => {
    const me = signedIn(c);
    if (!me) return c.json({ error: "请先登录" }, 401);
    await unregisterDevice(me.userId, c.req.param("id"));
    return c.json({ ok: true });
  });

  api.post("/hub/push/devices/:id/test", async (c) => {
    const me = signedIn(c);
    if (!me) return c.json({ error: "请先登录" }, 401);
    if (!tests.take(me.userId)) return c.json({ error: "测试发得太勤了，一分钟后再试" }, 429);
    const result = await dispatcher.test(me.userId, c.req.param("id"));
    return result ? c.json(result) : c.json({ error: "这部手机没有登记，或者登记已经失效" }, 404);
  });

  api.get("/hub/push/key", async (c) => requireAdmin(c) ?? c.json(await pushKeyView()));

  api.put("/hub/push/key", async (c) => {
    const refused = requireAdmin(c);
    if (refused) return refused;
    const { p8, keyId, teamId } = await jsonBody(c);
    if (typeof keyId !== "string" || typeof teamId !== "string" || (p8 !== undefined && typeof p8 !== "string")) return c.json({ error: "要给 .p8 密钥文件、Key ID 和 Team ID" }, 400);
    try {
      writePushKey({ keyId, teamId, ...(p8 ? { p8 } : {}) });
    } catch (error) {
      if (error instanceof PushKeyError) return c.json({ error: error.message }, 400);
      throw error;
    }
    return c.json(await pushKeyView());
  });

  api.delete("/hub/push/key", async (c) => {
    const refused = requireAdmin(c);
    if (refused) return refused;
    clearPushKey();
    // 没有密钥就替不了别的 Hub 转发；以后再配上，要管理员自己重新打开。
    await setRelayServing(false);
    await dropAllJobs();
    return c.json(await pushKeyView());
  });
}
