// 手机通知的接口（docs/hub.md 17.2、17.3），都由 Hub 自己处理，电脑不在线也能用：
//  · `/api/hub/push`、`/api/hub/push/devices…`：登录的人登记、注销自己的手机，给自己的手机发测试。令牌只进不出。
//  · `/api/hub/push/key`：管理员看、换、删苹果的推送密钥。私钥只进不出。
import type { Context, Hono } from "hono";
import type { PushStatus } from "@navi/shared/hub-push";
import { getUser } from "../../auth/store.js";
import { readCapped } from "../read-capped.js";
import { signedIn } from "../routes.js";
import { requireAdmin } from "../web-routes.js";
import { pushKeyView, type PushDispatcher } from "./dispatcher.js";
import { RateWindow } from "./intake.js";
import { clearPushKey, PushKeyError, readPushKey, writePushKey } from "./key.js";
import { deviceView, dropAllJobs, liveDevicesOf, readKeyProblem, registerDevice, unregisterDevice } from "./store.js";

const MAX_BODY_BYTES = 32 * 1024;
const DEVICE_NAME_MAX = 60;

async function jsonBody(c: Context): Promise<Record<string, unknown>> {
  const raw = await readCapped(c.req.raw, MAX_BODY_BYTES);
  try {
    const body: unknown = JSON.parse(raw?.toString("utf8") ?? "");
    return typeof body === "object" && body !== null && !Array.isArray(body) ? body as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** 没准备好的原因。只有一种环境不认的那种不算：另一种环境的手机照收。 */
async function notReady(): Promise<PushStatus["reason"]> {
  const read = readPushKey();
  if (read.kind === "missing") return "unconfigured";
  if (read.kind === "broken") return "key_rejected";
  const problem = await readKeyProblem(read.key.updatedAt);
  return problem && problem.reason !== "BadEnvironmentKeyIdInToken" ? "key_rejected" : null;
}

export function mountPushRoutes(api: Hono, dispatcher: PushDispatcher): void {
  const tests = new RateWindow({ max: 6, windowMs: 60_000 });

  api.get("/hub/push", async (c) => {
    const me = signedIn(c);
    if (!me) return c.json({ error: "请先登录" }, 401);
    const reason = await notReady();
    const status: PushStatus = { ready: reason === null, reason, devices: (await liveDevicesOf(me.userId)).map(deviceView) };
    return c.json(status);
  });

  api.post("/hub/push/devices", async (c) => {
    const me = signedIn(c);
    if (!me) return c.json({ error: "请先登录" }, 401);
    // 在读正文之前记下此刻是哪一把密钥：正文可以拖着慢慢传，传完时密钥已经重置的不收（store.ts registerDevice）。
    const keyHash = (await getUser(me.userId))?.keyHash ?? null;
    const { token, environment, name, replaces } = await jsonBody(c);
    if (typeof token !== "string" || !/^(?:[0-9a-fA-F]{2}){32,200}$/.test(token)) return c.json({ error: "token 要是苹果给的推送令牌（十六进制）" }, 400);
    if (environment !== "development" && environment !== "production") return c.json({ error: "environment 只能是 development 或 production" }, 400);
    if (typeof name !== "string" || (replaces !== undefined && typeof replaces !== "string")) return c.json({ error: "要给 name（这部手机叫什么）" }, 400);
    const row = await registerDevice({
      userId: me.userId, keyHash, token: token.toLowerCase(), environment,
      name: [...name.replace(/[\s\p{Cc}]+/gu, " ").trim()].slice(0, DEVICE_NAME_MAX).join("") || "iPhone", replaces: replaces || null,
    });
    return row ? c.json(deviceView(row)) : c.json({ error: "登录已经失效，重新登录后再打开通知" }, 401);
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
    await dropAllJobs();
    return c.json(await pushKeyView());
  });
}
