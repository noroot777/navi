// 打开任务预览的那一跳（docs/hub.md 13.1）。它在主域名上：在这里认人、挑机器，转给那台本机；本机发一张预览凭证，
// 回 302 到 `/preview/…`，Hub 核对过地址再改到预览域名上。之后的请求都凭 token 走 preview-host.ts。
//
// 看这一跳的一定是人（新标签页，或者工作台里的 iframe），所以打不开时回一页说明，不回 JSON。
import type { Context } from "hono";
import { HUB_FORWARD_HEADERS } from "@navi/shared/hub";
import { parsePreviewPath, previewMachineOf } from "../preview-token.js";
import { forwardableRequestHeaders, forwardToTunnel } from "./forward.js";
import { machineError, machineName, type MachinePick } from "./machine-pick.js";
import { escapeHtml, messagePage } from "./message-page.js";
import type { TunnelRegistry } from "./tunnel-registry.js";

const OPEN = /^\/api\/tasks\/([A-Za-z0-9_-]{1,80})\/preview\/open\/([A-Za-z0-9_-]{1,64})$/;

/** 本机给的跳转地址只认一种：同一个任务、同一个服务、token 写明就是这台机器。对不上回 null。 */
export function previewLocation(location: string | null, want: { taskId: string; serviceId: string; machine: string }, origin: string): string | null {
  if (!location?.startsWith("/preview/")) return null;
  let url: URL;
  try {
    url = new URL(location, origin);
  } catch {
    return null;
  }
  const path = url.origin === origin ? parsePreviewPath(url.pathname) : null;
  return path && path.taskId === want.taskId && path.serviceId === want.serviceId && path.machine === want.machine ? url.href : null;
}

const page = (title: string, body: string, status: number): Response => messagePage({ title, body: `<p>${body}</p>`, status, embeddable: true });

/** `origin`：配好的预览域名。 */
export async function openPreview(c: Context, registry: TunnelRegistry, pick: MachinePick, userId: string, origin: string): Promise<Response> {
  const asked = OPEN.exec(new URL(c.req.url).pathname);
  if (!asked || c.req.method !== "GET") return page("预览不存在", "从任务里重新打开一次。", 404);
  if (pick.kind === "unspecified" || pick.kind === "unknown") return page("打不开预览", machineError(pick.kind).error, 409);
  if (pick.kind === "unbound") return page("打不开预览", "你的账号还没绑定本机。", 409);
  const { binding } = pick;
  const navi = pick.machines.length > 1 ? `「${machineName(binding)}」上的 Navi` : "你的 Navi";
  const there = pick.machines.length > 1 ? "那台" : "自己";
  const entry = await registry.online(userId, binding.fingerprint);
  if (!entry) return page(`${navi} 不在线`, `预览跑在${there}电脑上。打开那边的 Navi，等它连回来再打开预览。`, 503);
  if (!(await entry.previewable)) {
    return page(`${navi} 要升级`, `它现在是 ${escapeHtml(entry.version)}，这个版本还不支持经 Hub 打开预览。在${there}电脑上把它升级到最新版，再打开一次。`, 409);
  }
  const reply = await forwardToTunnel(entry, c.req.raw, {
    headers: { ...forwardableRequestHeaders(c.req.raw.headers), [HUB_FORWARD_HEADERS.previewOrigin]: origin },
  });
  if (reply.status < 300 || reply.status >= 400) return reply;
  await reply.body?.cancel();
  const want = { taskId: asked[1]!, serviceId: asked[2]!, machine: previewMachineOf(entry.fingerprint) };
  const location = previewLocation(reply.headers.get("location"), want, origin);
  if (!location) return page("打不开预览", `${escapeHtml(navi)} 给的预览地址不对，Hub 没有放行。在${there}电脑上把它升级到最新版，再打开一次。`, 502);
  return new Response(null, { status: 302, headers: { location, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}
