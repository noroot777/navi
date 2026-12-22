// 预览域名上的两道闸（docs/hub.md 13.4、13.5）。不同的人共用这个域名，而本机不可信：它回的每个响应都可能是故意
// 写的，所以隔离靠 Hub 自己盖的头，本机给的同名头一律丢掉。
//
//  · 去程：浏览器带来的 cookie 只转这次预览自己的认领暗号；应用自己的 Authorization 只在页面自己发出来时转。
//  · 回程：CSP 整条换成 Hub 的（sandbox，不带 allow-same-origin）；Set-Cookie 只放认领暗号，属性由 Hub 重写；
//    会影响整个域名的头去掉。
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from "node:http2";
import { HUB_FORWARD_HEADERS } from "@navi/shared/hub";
import { forwardsAppAuth } from "../preview-app-auth.js";
import { PREVIEW_CLAIM, PREVIEW_GRANT_LIFE_MS, previewClaimCookie, type PreviewPath } from "../preview-token.js";
import { forwardableRequestHeaders } from "./forward.js";

const cookiesOf = (header: string): string[] => header.split(";").map((part) => part.trim());

/** `origin` 是预览域名的源，告诉本机浏览器眼里的地址是什么（本机据此改写绝对地址、核对 Origin）。 */
export function previewRequestHeaders(headers: Headers, path: PreviewPath, origin: string): OutgoingHttpHeaders {
  const out = forwardableRequestHeaders(headers);
  out[HUB_FORWARD_HEADERS.previewOrigin] = origin;
  const name = previewClaimCookie(path.token);
  const claim = cookiesOf(headers.get("cookie") ?? "").find((part) => part.startsWith(`${name}=`) && PREVIEW_CLAIM.test(part.slice(name.length + 1)));
  if (claim) out.cookie = claim;
  const auth = headers.get("authorization");
  if (auth && forwardsAppAuth(auth, headers.get("origin") ?? undefined, headers.get("sec-fetch-site") ?? undefined)) out.authorization = auth;
  return out;
}

/**
 * 收到任务这一级，不收到 token：页面里实际用的内容 token Hub 不知道（preview-access.ts）。别的预览的地址里有猜不到的
 * token，够不着。不设 frame-ancestors：嵌着应用自己那些 iframe 的页面在不透明源里，写什么都匹配不上，设了就打不开。
 */
export function previewCsp(origin: string, taskId: string | null): string {
  const http = taskId ? `${origin}/preview/${taskId}/` : "'none'";
  const sockets = taskId ? ` ${http.replace(/^https/, "wss")}` : "";
  return `sandbox allow-scripts allow-forms allow-modals allow-downloads allow-popups; connect-src ${http}${sockets}; form-action ${http}; frame-src ${http}; worker-src 'none'`;
}

/** Hub 盖在预览域名每一个响应上的头。 */
export const previewSafety = (origin: string, taskId: string | null): Record<string, string> => ({
  "content-security-policy": previewCsp(origin, taskId),
  "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "cache-control": "no-store",
  // 页面在不透明源里，它自己发的请求都算跨源：放它读自己这些响应。
  "access-control-allow-origin": "null", "access-control-allow-credentials": "true",
});

/** 逐跳头、cookie，和作用到整个域名（别人的预览也在上面）而不只是这一个响应的头。 */
const DROP = new Set([
  "connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-connection", "set-cookie", "set-cookie2",
  "content-security-policy-report-only", "x-frame-options",
  "clear-site-data", "strict-transport-security", "public-key-pins", "public-key-pins-report-only", "expect-ct", "alt-svc",
  "service-worker-allowed", "nel", "report-to", "reporting-endpoints", "accept-ch", "critical-ch", "origin-agent-cluster",
  "origin-trial", "activate-storage-access", "set-login", "supports-loading-mode", "observe-browsing-topics",
  // 浏览器会弹窗要密码，存下来以后对这个域名上别的预览也自动带；而 Basic 本来就不转给应用。
  "www-authenticate", "proxy-authenticate",
]);

/** 认领暗号：名字、值都对得上才放，其余属性不照抄本机写的。 */
function claimCookie(raw: string | string[] | undefined, path: PreviewPath): string | null {
  const name = previewClaimCookie(path.token);
  for (const cookie of raw === undefined ? [] : [raw].flat()) {
    const [pair, ...attributes] = cookiesOf(cookie);
    if (!pair?.startsWith(`${name}=`) || !PREVIEW_CLAIM.test(pair.slice(name.length + 1))) continue;
    const max = PREVIEW_GRANT_LIFE_MS / 1000;
    const asked = Number(attributes.map((part) => /^max-age=(\d+)$/i.exec(part)?.[1]).find(Boolean) ?? max);
    return `${pair}; Path=/preview/${path.taskId}/${path.token}/; Max-Age=${Math.min(asked, max)}; HttpOnly; Secure; SameSite=Lax`;
  }
  return null;
}

export function guardPreviewResponse(raw: IncomingHttpHeaders, path: PreviewPath, origin: string): Headers {
  const out = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (key.startsWith(":") || DROP.has(key) || value === undefined) continue;
    for (const one of Array.isArray(value) ? value : [value]) out.append(key, String(one));
  }
  for (const [key, value] of Object.entries(previewSafety(origin, path.taskId))) out.set(key, value);
  const claim = claimCookie(raw["set-cookie"], path);
  if (claim) out.append("set-cookie", claim);
  return out;
}
