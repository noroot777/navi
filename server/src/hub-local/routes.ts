// 本机这一侧的 `/api/hub/*`（docs/hub.md 5.5、6、7，hub-routes.md「本机新增的 Hub 相关路由」）。work 装配挂。
//
//  · 只认 Hub 来源：`GET /hub/identity`（Hub 每次心跳问本机此刻是哪份前端）、`POST /hub/status`（Hub 告诉本机
//    Hub 上有没有这份前端）。别的来源一律 404。
//  · 只认本机自己的页面（本机设置 → Hub），经 Hub 来的一律不收（路由分类 NEVER，Hub 也不转 `/api/hub/*`）：
//    连接状态、绑定前预览、绑定、解绑、权限开关、飞书深链那一问、留账；上传和导出前端包只认本机直连。
//
// 第一期只有**自用**的 Navi 能绑 Hub：经 Hub 来的请求以机主身份往下走（gate.ts），多人实例里「机主」是谁说不清。
// 绑着的不让转多人（auth/mode.ts）；万一转了（比如和一次在途的绑定撞上），连接器和身份闸都按多人模式不放行，
// 这里看状态、收紧、解绑照样能做（实例管理员），不至于锁死在一条关不掉的绑定上。
//
// 绑定、解绑要跨一次到 Hub 的网络往返，两端怎么收敛见 state.ts 顶部：每条绑定有号、Hub 只撤那个号；出发前记下
// 「没记成就撤回」，结果不确定时留给 cleanup.ts 重试；本机回写带着代号，中途解绑了就作废。
import type { Context, Hono } from "hono";
import {
  DEFAULT_HUB_LOCAL_PERMISSIONS, hubBindNotice,
  type HubBindPreviewView, type HubConnectionView, type HubLocalPermissions, type HubUnbindOutcome, type HubWebStatus, type HubWebStatusAck,
} from "@navi/shared/hub";
import { actorOf, isAccountHolder, isAdminActor } from "../auth/context.js";
import { isMultiUser } from "../auth/mode.js";
import { isLocalDirect } from "../auth/remote-access.js";
import { localIdentity, shortFingerprint } from "../handoff-identity.js";
import { revokeHubPreviews } from "../preview-access.js";
import { listHubAudit } from "./audit.js";
import { hubConnector, reportedWebIdentity } from "./connector.js";
import { retractHubBinding, runHubCleanups } from "./cleanup.js";
import { adoptHubFeishuLink, answerFeishuLink, feishuLinkView } from "./feishu-link.js";
import { bindMachine, HubCallError, newBindingId, previewBind, uploadWebBundle } from "./hub-client.js";
import { hubPrincipalOf } from "./principal.js";
import {
  hubBinding, hubBindInFlight, hubLifecycle, hubLocalState, normalizeHubUrl, UNCHANGED, updateHubBinding, updateHubState,
  withCleanup, withCleanupScope, withHubBindClaim, withoutCleanup, type CleanupScope, type HubLocalBinding,
} from "./state.js";
import { exportNameOf, importCommandOf, packLocalWeb, WebPackError } from "./web-pack.js";

const PERMISSION_KEYS = Object.keys(DEFAULT_HUB_LOCAL_PERMISSIONS) as (keyof HubLocalPermissions)[];

export async function hubConnectionView(): Promise<HubConnectionView> {
  const { binding, cleanups } = await hubLocalState();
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
    cleanup: { pending: cleanups.length, lastError: cleanups.find((entry) => entry.lastError)?.lastError ?? null },
  };
}

const failed = (c: Context, error: unknown): Response => {
  if (error instanceof HubCallError) return c.json({ error: error.message, hubStatus: error.status }, 502);
  if (error instanceof WebPackError) return c.json({ error: error.message }, 409);
  throw error;
};

/**
 * 机主本人在本机设置里操作。经 Hub 来的到不了这里（路由分类拦在前面），这里再拒一道。`revoke`：看状态、收紧、
 * 解绑这几样，多人模式下也让实例管理员做。
 */
async function ownerRefusal(c: Context, { localDirect, revoke = false }: { localDirect: boolean; revoke?: boolean }): Promise<Response | null> {
  if (hubPrincipalOf(c.req.raw)) return c.json({ error: "经 Hub 来的请求不能改本机的 Hub 设置" }, 403);
  const actor = actorOf(c);
  if (!isAccountHolder(actor)) return c.json({ error: "Hub 设置只能由机主本人在 Navi 页面上改" }, 403);
  if (await isMultiUser()) {
    if (!revoke) return c.json({ error: "第一期只有自用的 Navi 能绑定 Hub（多人实例里经 Hub 来的请求认不出是哪个人）" }, 409);
    if (!isAdminActor(actor)) return c.json({ error: "多人实例里只有管理员能收回 Hub 的访问" }, 403);
  }
  if (localDirect && !isLocalDirect(c)) return c.json({ error: "这一项只能在这台电脑上打开的 Navi 里做" }, 403);
  return null;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** 请求体必须是一个 JSON 对象；空的、读不懂的、`null`、数组都回 null，调用方答 400。 */
const bodyOf = async (c: Context): Promise<Record<string, unknown> | null> => {
  const body = await c.req.json().catch(() => undefined);
  return isObject(body) ? body : null;
};
const NOT_OBJECT = { error: "请求体要是一个 JSON 对象" };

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
  api.get("/hub/connection", async (c) => (await ownerRefusal(c, { localDirect: false, revoke: true })) ?? c.json(await hubConnectionView()));

  // 绑定前先问 Hub：这个码会绑到谁、管理员是谁，拿来写告知（6.6）。码不作废。
  api.post("/hub/connection/preview", async (c) => {
    const refused = await ownerRefusal(c, { localDirect: true });
    if (refused) return refused;
    const body = await bodyOf(c);
    if (!body) return c.json(NOT_OBJECT, 400);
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

  // 绑定。用户看过告知、勾了确认才收（acknowledged）。换一台 Hub 要先解绑现在这台。同一时刻只许一次在途。
  //
  // 出发前先记一笔「这个号没记成绑定就去 Hub 撤回」（state.ts），记成绑定时同一个事务里划掉。这一笔从记下到这次
  // 请求结束都归这里（withCleanupScope，抛错也放开），cleanup.ts 不来撤一次还在进行的绑定。去 Hub 绑没拿到能用的答复，不管回的
  // 是什么状态码（4xx 也可能是中间一层代理回的）都按「不知道」：当场按号撤一次（Hub 留墓碑，迟到的创建也会被拒），
  // 没撤成留给 cleanup.ts 重试。回来时这台电脑已经断开并解绑（代号变了）、或者转成了多人，这次绑定作废，同样撤回。
  api.post("/hub/connection", async (c) => {
    const refused = await ownerRefusal(c, { localDirect: true });
    if (refused) return refused;
    const body = await bodyOf(c);
    if (!body) return c.json(NOT_OBJECT, 400);
    const hubUrl = normalizeHubUrl(body.hubUrl);
    const code = typeof body.code === "string" ? body.code.trim() : "";
    if (!hubUrl || !code) return c.json({ error: "要给 Hub 地址和绑定码" }, 400);
    if (body.acknowledged !== true) return c.json({ error: "绑定前要先看过并确认那段告知（acknowledged: true）" }, 400);
    const busy = (): Response => c.json({ error: "另一处正在绑定 Hub：等它完成再试" }, 409);
    return withHubBindClaim<Response>(busy, (claim) => withCleanupScope(async (scope) => {
      const bindingId = newBindingId();
      scope.hold(bindingId);
      const at = hubLifecycle();
      const journaled = await updateHubState((state) => {
        if (state.binding && state.binding.hubUrl !== hubUrl) return UNCHANGED;
        return { ...state, cleanups: withCleanup(state.cleanups, { hubUrl, bindingId, why: "bind" }) };
      }, { at });
      if (!journaled.applied) {
        const other = journaled.state.binding;
        return c.json({ error: other ? `这台电脑已经绑在 ${other.hubUrl} 上：先断开并解绑，再绑新的` : "绑定还没开始就被取消了" }, 409);
      }
      const forget = () => updateHubState((state) => ({ ...state, cleanups: withoutCleanup(state.cleanups, bindingId) }));
      const retract = async (why: string, status: 409 | 502, extra: Record<string, unknown> = {}) => {
        const outcome = await retractHubBinding(scope, { hubUrl, bindingId });
        const tail = outcome.done ? "" : `。Hub 上要是已经绑上了，本机会在连得上时自动撤回（${outcome.error}）`;
        return c.json({ ...extra, error: `${why}${tail}`, hubUnbound: outcome.done }, status);
      };

      let preview: Awaited<ReturnType<typeof previewBind>>;
      try {
        preview = await previewBind(hubUrl, code);
      } catch (error) {
        await forget(); // 预览不改 Hub 上任何东西。
        return failed(c, error);
      }
      if (normalizeHubUrl(preview.publicUrl) !== hubUrl) {
        await forget();
        return c.json({ error: `这台 Hub 的公网地址是 ${preview.publicUrl}：请填这个地址再绑定` }, 409);
      }
      let result: Awaited<ReturnType<typeof bindMachine>>;
      try {
        result = await bindMachine(hubUrl, code, bindingId);
      } catch (error) {
        return retract(`没绑成（${(error as Error).message}）：这次绑定作废，重新拿一个码再绑`, 502, { hubStatus: error instanceof HubCallError ? error.status : 0 });
      }

      let refusal = "绑定期间这台电脑断开并解绑了 Hub：这次绑定作废";
      let write;
      try {
        write = await updateHubState(async (state) => {
          if (await isMultiUser()) {
            refusal = "绑定期间这台 Navi 转成了多人实例：第一期只有自用的 Navi 能绑定 Hub，这次绑定作废";
            return UNCHANGED;
          }
          const current = state.binding;
          return {
            binding: {
              hubUrl,
              bindingId,
              // 是不是管理员握手时 Hub 会再说一遍（101 应答头），这里先按预览里的管理员名单填。
              account: { userId: result.user.id, name: result.user.name, admin: preview.admins.includes(result.user.name), admins: preview.admins },
              boundAt: new Date().toISOString(),
              // 在途时关掉了「允许经 Hub 访问」：绑成了也是关着的。
              enabled: !claim.disabled,
              // 同一台 Hub 重新绑（比如在 Hub 上被解过）留着原来的开关。
              permissions: current?.hubUrl === hubUrl ? current.permissions : { ...DEFAULT_HUB_LOCAL_PERMISSIONS },
              feishuLinkPending: false,
            },
            // 换下来的那条（同一台 Hub 上的旧号）Hub 绑新的时已经顶掉了，不用撤。
            cleanups: withoutCleanup(state.cleanups, bindingId),
          };
        }, { at, bump: true });
      } catch (error) {
        const outcome = await retractHubBinding(scope, { hubUrl, bindingId });
        console.warn(`[navi] 绑定 Hub ${hubUrl} 时记不下绑定（${(error as Error).message}）${outcome.done ? "，已把 Hub 上那条撤回" : "，Hub 上那条留给之后重试撤回"}`);
        throw error;
      }
      if (!write.applied) return retract(refusal, 409);
      console.log(`[navi] 绑定了 Hub ${hubUrl}（账号 ${result.user.name}）`);
      await hubConnector.sync();
      // 飞书深链在记下绑定之后才动，而且和「这条绑定还在」放在同一次排队里核对：中途解绑了就不改。
      await updateHubBinding(async (current) => {
        if (!current) return UNCHANGED;
        const feishuLinkPending = await adoptHubFeishuLink(hubUrl);
        return feishuLinkPending ? { ...current, feishuLinkPending } : UNCHANGED;
      }, { at: write.lifecycle });
      return c.json(await hubConnectionView());
    }));
  });

  // 允许经 Hub 访问（关 = 断开隧道、不解绑）和四个权限开关（6.4）。
  //
  // 收紧当场生效到已经放进来的请求上：关掉「允许经 Hub 访问」当场断开隧道；关掉某一项开关换一条新隧道会话
  // （connector.ts），已经开着的终端输出、事件流随旧会话结束，重连后照新开关核对。
  api.patch("/hub/connection", async (c) => {
    const body = await bodyOf(c);
    if (!body) return c.json(NOT_OBJECT, 400);
    if ("enabled" in body && typeof body.enabled !== "boolean") return c.json({ error: "enabled 必须是布尔值" }, 400);
    const patch = body.permissions ?? {};
    if (!isObject(patch) || Object.entries(patch).some(([key, value]) => !PERMISSION_KEYS.includes(key as keyof HubLocalPermissions) || typeof value !== "boolean")) {
      return c.json({ error: `permissions 只认 ${PERMISSION_KEYS.join("、")} 这几项，值是布尔` }, 400);
    }
    // 放宽要在这台电脑上做：经配对设备打开的页面只能收紧，打开终端这种事不该在别的设备上点一下就成。
    const loosening = body.enabled === true || Object.values(patch).some((value) => value === true);
    const refused = await ownerRefusal(c, { localDirect: false, revoke: !loosening });
    if (refused) return refused;
    if (loosening && !isLocalDirect(c)) return c.json({ error: "放开经 Hub 的权限只能在这台电脑上打开的 Navi 里做（收紧在哪都行）" }, 403);
    // 绑定在途时关掉 / 打开「允许经 Hub 访问」记在那次绑定身上：绑成了照这个来。
    const claim = hubBindInFlight();
    if (claim && typeof body.enabled === "boolean") claim.disabled = !body.enabled;
    let disabled = false;
    let tightened = false;
    const write = await updateHubBinding((current) => {
      if (!current) return UNCHANGED;
      disabled = current.enabled && body.enabled === false;
      tightened = Object.entries(patch).some(([key, value]) => value === false && current.permissions[key as keyof HubLocalPermissions]);
      return {
        ...current,
        enabled: typeof body.enabled === "boolean" ? body.enabled : current.enabled,
        permissions: { ...current.permissions, ...(patch as Partial<HubLocalPermissions>) },
      };
    });
    if (!write.value) return claim && typeof body.enabled === "boolean" ? c.json(await hubConnectionView()) : c.json({ error: "还没绑定 Hub" }, 409);
    // 关了又马上打开时，sync() 只看得到打开之后的样子：关过就在这里收，之前经 Hub 签发的预览凭证不能活过来。
    if (disabled) revokeHubPreviews();
    await hubConnector.sync(tightened && !disabled ? { revoke: "收紧了经 Hub 的权限，换一条会话" } : {});
    return c.json(await hubConnectionView());
  });

  // 断开并解绑（6.1 第一条路）：本机先断开、清掉自己这一头（同一个事务里把这条的号记进待撤回），再按号去 Hub 上撤。
  // Hub 联系不上也照样解绑本机，留给 cleanup.ts 重试。有一次绑定在途就把它取消（代号加一，它回来时作废并撤回）。
  // 本机什么都没绑、只有待撤回的时候，当场再试一遍。记进待撤回的那一笔归这一下撤（withCleanupScope：从写库之前占住
  // 到这一下结束，写库、同步、撤回哪一步抛错都会放开，留给后台接手）。
  api.delete("/hub/connection", async (c) => {
    const refused = await ownerRefusal(c, { localDirect: false, revoke: true });
    if (refused) return refused;
    return withCleanupScope<Response>((scope) => unbindHere(c, scope));
  });

  async function unbindHere(c: Context, scope: CleanupScope): Promise<Response> {
    const cancelling = !!hubBindInFlight();
    const removed: { binding: HubLocalBinding | null } = { binding: null };
    const write = await updateHubState((state) => {
      removed.binding = state.binding;
      if (!state.binding && !cancelling) return UNCHANGED;
      const { binding } = state;
      if (binding?.bindingId) scope.hold(binding.bindingId);
      return {
        binding: null,
        cleanups: binding?.bindingId ? withCleanup(state.cleanups, { hubUrl: binding.hubUrl, bindingId: binding.bindingId, why: "unbind" }) : state.cleanups,
      };
    }, { bump: true });
    const binding = removed.binding;
    if (!write.applied) {
      if (!write.state.cleanups.length) return c.json({ error: "还没绑定 Hub" }, 409);
      await runHubCleanups();
      const left = (await hubLocalState()).cleanups;
      const outcome: HubUnbindOutcome = {
        view: await hubConnectionView(), hubUnbound: left.length === 0,
        warning: left.length ? `Hub 上还有 ${left.length} 条没撤回（${left[0]!.lastError ?? "原因不明"}），本机会在连得上时自动重试` : null,
      };
      return c.json(outcome);
    }
    let hubUnbound = true;
    let warning: string | null = cancelling ? "正在进行的那次绑定已取消；Hub 上要是已经绑上了，会随即撤回" : null;
    await hubConnector.sync();
    if (binding?.bindingId) {
      const outcome = await retractHubBinding(scope, { hubUrl: binding.hubUrl, bindingId: binding.bindingId });
      if (!outcome.done) {
        hubUnbound = false;
        warning = `Hub 那边暂时没解成（${outcome.error}）。这台电脑已经不会再连它，本机会在连得上时自动重试；也可以在 Hub 的「我的账号」里解绑`;
      }
    } else if (binding) {
      hubUnbound = false;
      warning = "这条绑定是旧版本记下的，没有绑定号，本机撤不了：在 Hub 的「我的账号」里解绑";
    }
    if (binding) console.log(`[navi] 解绑了 Hub ${binding.hubUrl}${hubUnbound ? "" : "（Hub 那边没解成）"}`);
    const outcome: HubUnbindOutcome = { view: await hubConnectionView(), hubUnbound, warning };
    return c.json(outcome);
  }

  // 飞书深链那一问（第 7 节）：用户自己填过别的地址时，改不改成 Hub 的。
  // 答的是哪一条绑定的那一问：带着读绑定时的代号写，中途解绑或换了绑定就不把新一轮的询问清掉。
  api.post("/hub/connection/feishu-link", async (c) => {
    const refused = await ownerRefusal(c, { localDirect: false });
    if (refused) return refused;
    const body = await bodyOf(c);
    if (!body) return c.json(NOT_OBJECT, 400);
    if (body.use !== "hub" && body.use !== "keep") return c.json({ error: "use 要是 hub 或 keep" }, 400);
    // 改深链和「这条绑定还在」放在同一次排队里：中途解绑或换了绑定，深链也不动。
    const use = body.use;
    const at = hubLifecycle();
    let error: { error: string } | null = null;
    const write = await updateHubBinding(async (current) => {
      if (!current) return UNCHANGED;
      error = await answerFeishuLink(current.hubUrl, use);
      return error ? UNCHANGED : { ...current, feishuLinkPending: false };
    }, { at });
    if (error) return c.json(error, 400);
    if (!write.value) return c.json({ error: "还没绑定 Hub" }, 409);
    if (!write.applied) return c.json({ error: "Hub 的绑定刚刚变了（解绑或重新绑定了）：刷新设置页再答" }, 409);
    return c.json(await hubConnectionView());
  });

  api.get("/hub/audit", async (c) => (await ownerRefusal(c, { localDirect: false, revoke: true }))
    ?? c.json(await listHubAudit(Number(c.req.query("limit") ?? 200) || 200)));

  // 把这份前端传到 Hub（5.5）：Hub 管理员本人每次现输自己的个人密钥。密钥只在这一次请求里用：不存、不写日志、
  // 不进留账。
  api.post("/hub/upload-web", async (c) => {
    const refused = await ownerRefusal(c, { localDirect: true });
    if (refused) return refused;
    const binding = await hubBinding();
    if (!binding) return c.json({ error: "还没绑定 Hub" }, 409);
    const body = await bodyOf(c);
    if (!body) return c.json(NOT_OBJECT, 400);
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
