// Hub 自己的接口（docs/hub.md 6.1、hub-routes.md「新增 /hub/*」）。只有 Hub 装配挂（boot-hub.ts）。
//
//  · 浏览器 ↔ Hub：`/api/hub/*`。绑定码、名下的机器、绑定列表、改名、解绑、健康检查。照常过身份闸。产物仓库和 Hub 设置在
//    web-routes.ts。
//  · 本机 ↔ Hub：`/_hub/bind`、`/_hub/bind/preview`、`/_hub/unbind`。本机连接器（server/src/hub-local/）拿
//    用户抄过去的绑定码先问「会绑到谁」、再换绑定，点「断开并解绑」时自己来解。它们不在 `/api` 下，身份闸把它们
//    当页面路径放过（匿名可达，middleware.ts `isSpaShell`）—— 凭据在这里验：码（预览）、码 + 本机签名（绑定）、
//    这台机器已绑的公钥验签（解绑）。
//    隧道（`/_hub/tunnel`、`/_hub/tunnel-ws`）是 HTTP 升级，不经 Hono（tunnel-registry.ts）；这里只回答
//    「升级头被中间层吃掉了」那一种。
import type { Context, Hono } from "hono";
import { createPublicKey } from "node:crypto";
import {
  HUB_BINDING_ID_PATTERN, HUB_MACHINE_NAME_MAX, HUB_TUNNEL_PATH, HUB_TUNNEL_WS_PATH, hubBindCanonical, hubUnbindCanonical,
  type HubBindCodeState, type HubBindPreview, type HubBindRequest, type HubBindResult, type HubUnbindRequest, type HubUnbindResult,
} from "@navi/shared/hub";
import { actorOf, isAccountHolder, isAdminActor } from "../auth/context.js";
import { instanceConfig } from "../auth/mode.js";
import { fingerprintOf, verifyWithPeerKey } from "../handoff-identity.js";
import { canSignIn, listUsers } from "../auth/store.js";
import { bindCodeState, bindingsOfUser, listBindings, mintBindCode, previewBindCode, redeemBindCode, renameMachine, unbindInstance, unbindMachine } from "./bindings.js";
import { machineView } from "./machine-pick.js";
import type { TunnelRegistry } from "./tunnel-registry.js";
import { now } from "../util.js";

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** 本机签名里的时间戳只收前后这么久（同原型）。码只能用一次，重放这份签名换不到第二条绑定。 */
const BIND_TS_WINDOW_MS = 2 * 60_000;

export function signedIn(c: Context): { userId: string; admin: boolean } | null {
  const actor = actorOf(c);
  return isAccountHolder(actor) && actor.userId ? { userId: actor.userId, admin: isAdminActor(actor) } : null;
}

export function mountHubRoutes(api: Hono, registry: TunnelRegistry, counts: () => { tunnels: number; builds: number }): void {
  const peek = (userId: string, fingerprint: string) => registry.peek(userId, fingerprint);
  // 免登录（middleware.ts PUBLIC_API_PATHS）：systemd、脚本、nginx 后面的探针拿它判断「这台在不在」。
  // 只答数目，不答任何账号的信息。
  api.get("/hub/health", (c) => c.json({ ok: true, hub: true, ts: now(), ...counts() }));

  api.post("/hub/bind-code", async (c) => {
    const me = signedIn(c);
    if (!me) return c.json({ error: "请先登录" }, 401);
    return c.json(await mintBindCode(me.userId));
  });

  // 刚拿的那个码绑成了没有、绑的是哪台：页面拿了码就等着问这个。
  api.get("/hub/bind-code/:id", async (c) => {
    const me = signedIn(c);
    if (!me) return c.json({ error: "请先登录" }, 401);
    const found = await bindCodeState(c.req.param("id"), me.userId);
    if (!found) return c.json({ error: "没有这个绑定码" }, 404);
    const state: HubBindCodeState = found.state === "bound" ? { state: "bound", machine: machineView(found.binding, peek) } : { state: found.state };
    return c.json(state);
  });

  // 我名下的机器（HubMachineView），给网页和手机选机器用。管理员也只看得到自己的：别人的机器他打不开。
  api.get("/hub/machines", async (c) => {
    const me = signedIn(c);
    if (!me) return c.json({ error: "请先登录" }, 401);
    return c.json((await bindingsOfUser(me.userId)).map((row) => machineView(row, peek)));
  });

  // 管理员看全部，别人只看自己的。
  api.get("/hub/bindings", async (c) => {
    const me = signedIn(c);
    if (!me) return c.json({ error: "请先登录" }, 401);
    return c.json(await listBindings(me.admin ? {} : { userId: me.userId }));
  });

  // 只改自己名下的，管理员也一样：名字是机主自己认电脑用的。
  api.patch("/hub/bindings/:fingerprint", async (c) => {
    const me = signedIn(c);
    if (!me) return c.json({ error: "请先登录" }, 401);
    const body: unknown = await c.req.json().catch(() => null);
    if (!isObject(body) || typeof body.name !== "string") return c.json({ error: "要给 name（空串 = 用回电脑自己的名字）" }, 400);
    const name = body.name.replace(/[\s\p{Cc}]+/gu, " ").trim();
    if (name.length > HUB_MACHINE_NAME_MAX) return c.json({ error: `名字最长 ${HUB_MACHINE_NAME_MAX} 个字` }, 400);
    const row = await renameMachine(c.req.param("fingerprint").toLowerCase(), me.userId, name);
    return row ? c.json(machineView(row, peek)) : c.json({ error: "没有这条绑定" }, 404);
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

  // 绑定前问一句：这个码会绑到哪个账号、管理员是谁（本机绑定前的告知要写出管理员，6.6）。不作废码。
  app.post("/_hub/bind/preview", async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isObject(body) || typeof body.code !== "string") return c.json({ error: "要给 code" }, 400);
    const outcome = await previewBindCode(body.code);
    if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
    const { hubPublicUrl } = await instanceConfig();
    if (!hubPublicUrl) return c.json({ error: "这台 Hub 的库里没有公网地址（hubPublicUrl）" }, 503);
    const admins = (await listUsers()).filter((row) => row.role === "admin" && canSignIn(row))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((row) => row.name);
    const preview: HubBindPreview = { publicUrl: hubPublicUrl, account: { name: outcome.user.name }, admins };
    return c.json(preview);
  });

  // 本机设置里点「断开并解绑」（6.1 的第一条路），或者本机撤回一次没记下的绑定：用这台机器的公钥验签，只撤
  // `bindingId` 那一条并记下墓碑，在线的隧道当场断开（unbindInstance 发撤销通知）。那一条在不在都答 200：墓碑
  // 保证这一号之后也不会再生效，本机据此才把要撤回的那一笔划掉。`removed` 说这一次有没有删掉一条。
  app.post("/_hub/unbind", async (c) => {
    const raw: unknown = await c.req.json().catch(() => null);
    const body = (isObject(raw) ? raw : {}) as Partial<HubUnbindRequest>;
    const { publicKey, bindingId, nonce, signature } = body;
    const ts = Number(body.ts);
    if (typeof publicKey !== "string" || typeof bindingId !== "string" || typeof nonce !== "string" || typeof signature !== "string" || !Number.isFinite(ts)) {
      return c.json({ error: "解绑请求缺字段：要 publicKey、bindingId、ts、nonce、signature" }, 400);
    }
    if (Math.abs(Date.now() - ts) > BIND_TS_WINDOW_MS) return c.json({ error: "时间戳超出窗口：两台机器的时钟差太多了" }, 400);
    const { hubPublicUrl } = await instanceConfig();
    if (!hubPublicUrl) return c.json({ error: "这台 Hub 的库里没有公网地址（hubPublicUrl），解绑签名没法核对" }, 503);
    const fingerprint = fingerprintOf(publicKey);
    const canonical = hubUnbindCanonical({ hubHost: new URL(hubPublicUrl).host, ts, nonce, fingerprint, bindingId });
    if (!verifyWithPeerKey(publicKey, canonical, signature)) return c.json({ error: "签名验不过（签的 Hub 地址对不上，或者不是这把私钥签的）" }, 401);
    // 指纹由公钥算出，签名验过就证明来的是这台机器。按号删，不看账号是否停用：解绑不该因为账号被停用就做不了。
    if (!HUB_BINDING_ID_PATTERN.test(bindingId)) return c.json({ error: "bindingId 的形状不对" }, 400);
    const removed = await unbindInstance(fingerprint, bindingId);
    const result: HubUnbindResult = { ok: true, removed: !!removed };
    return c.json(result);
  });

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
    if (body.bindingId !== undefined && (typeof body.bindingId !== "string" || !HUB_BINDING_ID_PATTERN.test(body.bindingId))) {
      return c.json({ error: "bindingId 的形状不对（16–64 位字母、数字、- 或 _）" }, 400);
    }
    const outcome = await redeemBindCode({ code, publicKey, machineName: typeof body.machineName === "string" ? body.machineName : "", bindingId: body.bindingId });
    if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
    const result: HubBindResult = { user: outcome.user, fingerprint: outcome.binding.fingerprint, bindingId: outcome.binding.id };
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
