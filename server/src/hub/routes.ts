// Hub 自己的接口（docs/hub.md 6.1、hub-routes.md「新增 /hub/*」）。只有 Hub 装配挂（boot-hub.ts）。
//
//  · 浏览器 ↔ Hub：`/api/hub/*`。绑定码、绑定列表、解绑、健康检查。照常过身份闸。产物仓库和 Hub 设置在
//    web-routes.ts。
//  · 本机 ↔ Hub：`/_hub/bind`。本机连接器（第 14 节第 6 条）拿用户抄过去的绑定码来换绑定。它不在 `/api`
//    下，身份闸把它当页面路径放过（匿名可达，middleware.ts `isSpaShell`）—— 凭据在这里验：码 + 本机签名。
//    隧道（`/_hub/tunnel`、`/_hub/tunnel-ws`）是 HTTP 升级，不经 Hono（tunnel-registry.ts）；这里只回答
//    「升级头被中间层吃掉了」那一种。
import type { Context, Hono } from "hono";
import { createPublicKey } from "node:crypto";
import { HUB_TUNNEL_PATH, HUB_TUNNEL_WS_PATH, hubBindCanonical, type HubBindRequest, type HubBindResult } from "@navi/shared/hub";
import { actorOf, isAccountHolder, isAdminActor } from "../auth/context.js";
import { instanceConfig } from "../auth/mode.js";
import { verifyWithPeerKey } from "../handoff-identity.js";
import { listBindings, mintBindCode, redeemBindCode, unbindMachine } from "./bindings.js";
import { now } from "../util.js";

/** 本机签名里的时间戳只收前后这么久（同原型）。码只能用一次，重放这份签名换不到第二条绑定。 */
const BIND_TS_WINDOW_MS = 2 * 60_000;

export function signedIn(c: Context): { userId: string; admin: boolean } | null {
  const actor = actorOf(c);
  return isAccountHolder(actor) && actor.userId ? { userId: actor.userId, admin: isAdminActor(actor) } : null;
}

export function mountHubRoutes(api: Hono, counts: () => { tunnels: number; builds: number }): void {
  // 免登录（middleware.ts PUBLIC_API_PATHS）：systemd、脚本、nginx 后面的探针拿它判断「这台在不在」。
  // 只答数目，不答任何账号的信息。
  api.get("/hub/health", (c) => c.json({ ok: true, hub: true, ts: now(), ...counts() }));

  api.post("/hub/bind-code", async (c) => {
    const me = signedIn(c);
    if (!me) return c.json({ error: "请先登录" }, 401);
    return c.json(await mintBindCode(me.userId));
  });

  // 管理员看全部，别人只看自己的。
  api.get("/hub/bindings", async (c) => {
    const me = signedIn(c);
    if (!me) return c.json({ error: "请先登录" }, 401);
    return c.json(await listBindings(me.admin ? {} : { userId: me.userId }));
  });

  api.delete("/hub/bindings/:fingerprint", async (c) => {
    const me = signedIn(c);
    if (!me) return c.json({ error: "请先登录" }, 401);
    const fingerprint = c.req.param("fingerprint").toLowerCase();
    const row = (await listBindings()).find((b) => b.fingerprint === fingerprint);
    // 别人的绑定对非管理员当作不存在：不确认「这个指纹绑在别人名下」。
    if (!row || (!me.admin && row.userId !== me.userId)) return c.json({ error: "没有这条绑定" }, 404);
    if (!(await unbindMachine(fingerprint, row.userId))) return c.json({ error: "这条绑定刚刚变了（解绑或换绑了），刷新再看" }, 409);
    return c.json({ ok: true });
  });
}

/** `/_hub/*`：挂在 `/api` 之外（boot-hub.ts 的 `pages`）。 */
export function mountHubMachineRoutes(app: Hono): void {
  // 隧道地址收到的不是升级请求：中间某一层把 Upgrade 头吃掉了。明确回 426，本机据此退到 WebSocket。
  for (const path of [HUB_TUNNEL_PATH, HUB_TUNNEL_WS_PATH]) {
    app.all(path, (c) => c.json({ error: "这里只接受隧道升级请求（中间那一层把 Upgrade 头去掉了？）" }, 426));
  }

  app.post("/_hub/bind", async (c) => {
    const body = await c.req.json<Partial<HubBindRequest>>().catch(() => ({} as Partial<HubBindRequest>));
    const { code, publicKey, nonce, signature } = body;
    const ts = Number(body.ts);
    if (typeof code !== "string" || typeof publicKey !== "string" || typeof nonce !== "string" || typeof signature !== "string" || !Number.isFinite(ts)) {
      return c.json({ error: "绑定请求缺字段：要 code、publicKey、ts、nonce、signature" }, 400);
    }
    if (!isEd25519(publicKey)) return c.json({ error: "publicKey 不是 ed25519 公钥（SPKI DER 的 base64）" }, 400);
    if (Math.abs(Date.now() - ts) > BIND_TS_WINDOW_MS) return c.json({ error: "时间戳超出窗口：两台机器的时钟差太多了" }, 400);
    const { hubPublicUrl } = await instanceConfig();
    // init 必定写了它（hub/init.ts）；手改过库才会走到这里。
    if (!hubPublicUrl) return c.json({ error: "这台 Hub 的库里没有公网地址（hubPublicUrl），绑定签名没法核对" }, 503);
    const canonical = hubBindCanonical({ hubHost: new URL(hubPublicUrl).host, ts, nonce, code });
    if (!verifyWithPeerKey(publicKey, canonical, signature)) return c.json({ error: "签名验不过（签的 Hub 地址对不上，或者不是这把私钥签的）" }, 401);
    const outcome = await redeemBindCode({ code, publicKey, machineName: typeof body.machineName === "string" ? body.machineName : "" });
    if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
    const result: HubBindResult = { user: outcome.user, fingerprint: outcome.binding.fingerprint };
    return c.json(result);
  });
}

function isEd25519(publicKeyB64: string): boolean {
  try {
    return createPublicKey({ key: Buffer.from(publicKeyB64, "base64"), format: "der", type: "spki" }).asymmetricKeyType === "ed25519";
  } catch {
    return false;
  }
}
