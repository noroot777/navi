// 本机这一侧的 `/api/hub/*`（docs/hub.md 5.5、6、7，hub-routes.md「本机新增的 Hub 相关路由」）。work 装配挂。
//
//  · 只认 Hub 来源：`GET /hub/identity`（Hub 每次心跳问本机此刻是哪份前端）、`POST /hub/status`（Hub 告诉本机
//    Hub 上有没有这份前端）。别的来源一律 404。
//  · 只认本机自己的页面（本机设置 → Hub），经 Hub 来的一律不收（路由分类 NEVER，Hub 也不转 `/api/hub/*`）：
//    连接状态、绑定前预览、绑定、解绑、权限开关、飞书深链那一问、留账；上传和导出前端包只认本机直连。
//
// 第一期只有**自用**的 Navi 能绑 Hub：经 Hub 来的请求以机主身份往下走（gate.ts），多人实例里「机主」是谁说不清。
import type { Context, Hono } from "hono";
import {
  DEFAULT_HUB_LOCAL_PERMISSIONS, hubBindNotice,
  type HubBindPreviewView, type HubConnectionView, type HubLocalPermissions, type HubUnbindOutcome, type HubWebStatus, type HubWebStatusAck,
} from "@navi/shared/hub";
import { actorOf, isAccountHolder } from "../auth/context.js";
import { isMultiUser } from "../auth/mode.js";
import { isLocalDirect } from "../auth/remote-access.js";
import { localIdentity, shortFingerprint } from "../handoff-identity.js";
import { listHubAudit } from "./audit.js";
import { hubConnector, reportedWebIdentity } from "./connector.js";
import { adoptHubFeishuLink, answerFeishuLink, feishuLinkView } from "./feishu-link.js";
import { bindMachine, HubCallError, previewBind, unbindMachine, uploadWebBundle } from "./hub-client.js";
import { hubPrincipalOf } from "./principal.js";
import { hubBinding, normalizeHubUrl, updateHubBinding } from "./state.js";
import { exportNameOf, importCommandOf, packLocalWeb, WebPackError } from "./web-pack.js";

const PERMISSION_KEYS = Object.keys(DEFAULT_HUB_LOCAL_PERMISSIONS) as (keyof HubLocalPermissions)[];

export async function hubConnectionView(): Promise<HubConnectionView> {
  const binding = await hubBinding();
  const { fingerprint } = localIdentity();
  const identity = reportedWebIdentity();
  const known = identity.version !== "dev+unknown";
  const exportName = known ? exportNameOf(identity.version, identity.webHash) : null;
  return {
    bound: !!binding,
    hubUrl: binding?.hubUrl ?? null,
    account: binding?.account ?? null,
    boundAt: binding?.boundAt ?? null,
    fingerprint,
    shortFingerprint: shortFingerprint(fingerprint),
    enabled: binding?.enabled ?? false,
    permissions: binding?.permissions ?? { ...DEFAULT_HUB_LOCAL_PERMISSIONS },
    tunnel: hubConnector.tunnelStatus(),
    web: {
      version: known ? identity.version : null,
      webHash: known ? identity.webHash : null,
      webOnHub: binding ? hubConnector.webOnHub() : null,
      exportName,
      importCommand: exportName ? importCommandOf(exportName) : null,
    },
    feishuLink: binding ? await feishuLinkView(binding.hubUrl, binding.feishuLinkPending) : null,
  };
}

const failed = (c: Context, error: unknown): Response => {
  if (error instanceof HubCallError) return c.json({ error: error.message, hubStatus: error.status }, 502);
  if (error instanceof WebPackError) return c.json({ error: error.message }, 409);
  throw error;
};

/** 机主本人在本机设置里操作。经 Hub 来的到不了这里（路由分类拦在前面），这里再拒一道。 */
async function ownerRefusal(c: Context, { localDirect }: { localDirect: boolean }): Promise<Response | null> {
  if (hubPrincipalOf(c.req.raw)) return c.json({ error: "经 Hub 来的请求不能改本机的 Hub 设置" }, 403);
  if (!isAccountHolder(actorOf(c))) return c.json({ error: "Hub 设置只能由机主本人在 Navi 页面上改" }, 403);
  if (await isMultiUser()) return c.json({ error: "第一期只有自用的 Navi 能绑定 Hub（多人实例里经 Hub 来的请求认不出是哪个人）" }, 409);
  if (localDirect && !isLocalDirect(c)) return c.json({ error: "这一项只能在这台电脑上打开的 Navi 里做" }, 403);
  return null;
}

const bodyOf = async (c: Context): Promise<Record<string, unknown>> =>
  (await c.req.json().catch(() => ({}))) as Record<string, unknown>;

export function mountHubLocalRoutes(api: Hono): void {
  // ── 只认 Hub 来源 ───────────────────────────────────────────────────────────
  api.get("/hub/identity", (c) => {
    if (!hubPrincipalOf(c.req.raw)) return c.json({ error: "没有这个接口" }, 404);
    return c.json(reportedWebIdentity());
  });

  api.post("/hub/status", async (c) => {
    const principal = hubPrincipalOf(c.req.raw);
    if (!principal) return c.json({ error: "没有这个接口" }, 404);
    const status = await c.req.json<HubWebStatus>().catch(() => null);
    if (!status || typeof status !== "object") return c.json({ error: "状态通知读不懂" }, 400);
    const ack: HubWebStatusAck = { appliedSeq: hubConnector.applyWebStatus(principal.session, status) };
    return c.json(ack);
  });

  // ── 本机设置 → Hub ─────────────────────────────────────────────────────────
  api.get("/hub/connection", async (c) => (await ownerRefusal(c, { localDirect: false })) ?? c.json(await hubConnectionView()));

  // 绑定前先问 Hub：这个码会绑到谁、管理员是谁，拿来写告知（6.6）。码不作废。
  api.post("/hub/connection/preview", async (c) => {
    const refused = await ownerRefusal(c, { localDirect: true });
    if (refused) return refused;
    const body = await bodyOf(c);
    const hubUrl = normalizeHubUrl(body.hubUrl);
    if (!hubUrl) return c.json({ error: "Hub 地址要是 https:// 开头的完整地址，如 https://navi.example.com" }, 400);
    if (typeof body.code !== "string" || !body.code.trim()) return c.json({ error: "要填 Hub 上拿到的绑定码" }, 400);
    try {
      const preview = await previewBind(hubUrl, body.code.trim());
      // 本机只签用户填的这个地址的主机名（不信 Hub 自报的那个），两者不一样时 Hub 会验不过签名：当场说清该填哪个。
      if (normalizeHubUrl(preview.publicUrl) !== hubUrl) {
        return c.json({ error: `这台 Hub 的公网地址是 ${preview.publicUrl}：请填这个地址再绑定` }, 409);
      }
      const view: HubBindPreviewView = { hubUrl, preview, notice: hubBindNotice({ hubUrl, admins: preview.admins }) };
      return c.json(view);
    } catch (error) {
      return failed(c, error);
    }
  });

  // 绑定。用户看过告知、勾了确认才收（acknowledged）。换一台 Hub 要先解绑现在这台。
  api.post("/hub/connection", async (c) => {
    const refused = await ownerRefusal(c, { localDirect: true });
    if (refused) return refused;
    const body = await bodyOf(c);
    const hubUrl = normalizeHubUrl(body.hubUrl);
    const code = typeof body.code === "string" ? body.code.trim() : "";
    if (!hubUrl || !code) return c.json({ error: "要给 Hub 地址和绑定码" }, 400);
    if (body.acknowledged !== true) return c.json({ error: "绑定前要先看过并确认那段告知（acknowledged: true）" }, 400);
    const existing = await hubBinding();
    if (existing && existing.hubUrl !== hubUrl) return c.json({ error: `这台电脑已经绑在 ${existing.hubUrl} 上：先断开并解绑，再绑新的` }, 409);
    try {
      const preview = await previewBind(hubUrl, code);
      if (normalizeHubUrl(preview.publicUrl) !== hubUrl) return c.json({ error: `这台 Hub 的公网地址是 ${preview.publicUrl}：请填这个地址再绑定` }, 409);
      const result = await bindMachine(hubUrl, code);
      const feishuLinkPending = await adoptHubFeishuLink(hubUrl);
      await updateHubBinding((current) => ({
        hubUrl,
        // 是不是管理员握手时 Hub 会再说一遍（101 应答头），这里先按预览里的管理员名单填。
        account: { userId: result.user.id, name: result.user.name, admin: preview.admins.includes(result.user.name), admins: preview.admins },
        boundAt: new Date().toISOString(),
        enabled: true,
        // 同一台 Hub 重新绑（比如在 Hub 上被解过）留着原来的开关。
        permissions: current?.hubUrl === hubUrl ? current.permissions : { ...DEFAULT_HUB_LOCAL_PERMISSIONS },
        feishuLinkPending,
      }));
      console.log(`[navi] 绑定了 Hub ${hubUrl}（账号 ${result.user.name}）`);
      await hubConnector.sync();
      return c.json(await hubConnectionView());
    } catch (error) {
      return failed(c, error);
    }
  });

  // 允许经 Hub 访问（关 = 断开隧道、不解绑）和四个权限开关（6.4）。
  api.patch("/hub/connection", async (c) => {
    const refused = await ownerRefusal(c, { localDirect: false });
    if (refused) return refused;
    const body = await bodyOf(c);
    if ("enabled" in body && typeof body.enabled !== "boolean") return c.json({ error: "enabled 必须是布尔值" }, 400);
    const patch = (body.permissions ?? {}) as Record<string, unknown>;
    if (typeof patch !== "object" || Object.entries(patch).some(([key, value]) => !PERMISSION_KEYS.includes(key as keyof HubLocalPermissions) || typeof value !== "boolean")) {
      return c.json({ error: `permissions 只认 ${PERMISSION_KEYS.join("、")} 这几项，值是布尔` }, 400);
    }
    // 放宽要在这台电脑上做：经配对设备打开的页面只能收紧，打开终端这种事不该在别的设备上点一下就成。
    const loosening = body.enabled === true || Object.values(patch).some((value) => value === true);
    if (loosening && !isLocalDirect(c)) return c.json({ error: "放开经 Hub 的权限只能在这台电脑上打开的 Navi 里做（收紧在哪都行）" }, 403);
    const next = await updateHubBinding((current) => current && {
      ...current,
      enabled: typeof body.enabled === "boolean" ? body.enabled : current.enabled,
      permissions: { ...current.permissions, ...(patch as Partial<HubLocalPermissions>) },
    });
    if (!next) return c.json({ error: "还没绑定 Hub" }, 409);
    await hubConnector.sync();
    return c.json(await hubConnectionView());
  });

  // 断开并解绑（6.1 第一条路）：本机先断开、清掉自己这一头，再去 Hub 上解。Hub 联系不上也照样解绑本机，说清 Hub
  // 上那条还在、去哪解。
  api.delete("/hub/connection", async (c) => {
    const refused = await ownerRefusal(c, { localDirect: false });
    if (refused) return refused;
    const binding = await hubBinding();
    if (!binding) return c.json({ error: "还没绑定 Hub" }, 409);
    await updateHubBinding(() => null);
    await hubConnector.sync();
    let hubUnbound = true;
    let warning: string | null = null;
    try {
      await unbindMachine(binding.hubUrl);
    } catch (error) {
      // 404：Hub 上本来就没有这条了（在 Hub 上解过），也算解干净了。
      if (!(error instanceof HubCallError && error.status === 404)) {
        hubUnbound = false;
        warning = `Hub 那边没解成（${(error as Error).message}）。这台电脑已经不会再连它；要把 Hub 上那条也清掉，在 Hub 的「我的账号」里解绑`;
      }
    }
    console.log(`[navi] 解绑了 Hub ${binding.hubUrl}${hubUnbound ? "" : "（Hub 那边没解成）"}`);
    const outcome: HubUnbindOutcome = { view: await hubConnectionView(), hubUnbound, warning };
    return c.json(outcome);
  });

  // 飞书深链那一问（第 7 节）：用户自己填过别的地址时，改不改成 Hub 的。
  api.post("/hub/connection/feishu-link", async (c) => {
    const refused = await ownerRefusal(c, { localDirect: false });
    if (refused) return refused;
    const body = await bodyOf(c);
    if (body.use !== "hub" && body.use !== "keep") return c.json({ error: "use 要是 hub 或 keep" }, 400);
    const binding = await hubBinding();
    if (!binding) return c.json({ error: "还没绑定 Hub" }, 409);
    const result = await answerFeishuLink(binding.hubUrl, body.use);
    if (result) return c.json(result, 400);
    await updateHubBinding((current) => current && { ...current, feishuLinkPending: false });
    return c.json(await hubConnectionView());
  });

  api.get("/hub/audit", async (c) => (await ownerRefusal(c, { localDirect: false }))
    ?? c.json(await listHubAudit(Number(c.req.query("limit") ?? 200) || 200)));

  // 把这份前端传到 Hub（5.5）：Hub 管理员本人每次现输自己的个人密钥。密钥只在这一次请求里用：不存、不写日志、
  // 不进留账。
  api.post("/hub/upload-web", async (c) => {
    const refused = await ownerRefusal(c, { localDirect: true });
    if (refused) return refused;
    const binding = await hubBinding();
    if (!binding) return c.json({ error: "还没绑定 Hub" }, 409);
    const body = await bodyOf(c);
    const adminKey = typeof body.adminKey === "string" ? body.adminKey.trim() : "";
    if (!adminKey) return c.json({ error: "要填 Hub 管理员的个人密钥" }, 400);
    try {
      const { bundle } = packLocalWeb();
      return c.json(await uploadWebBundle(binding.hubUrl, adminKey, bundle));
    } catch (error) {
      return failed(c, error);
    }
  });

  // 导出前端包：非管理员把它交给管理员，管理员在服务器上 `navi hub import-web --allow-unsigned <文件>`。
  api.get("/hub/export-web", async (c) => {
    const refused = await ownerRefusal(c, { localDirect: true });
    if (refused) return refused;
    try {
      const { bundle, name } = packLocalWeb();
      return new Response(new Uint8Array(bundle), {
        headers: { "content-type": "application/gzip", "content-disposition": `attachment; filename="${name}"`, "x-navi-import-command": importCommandOf(name) },
      });
    } catch (error) {
      return failed(c, error);
    }
  });
}
