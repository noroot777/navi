// 用 POST 开出来的页面（原生表单直接回一页 HTML、一段 JSON、一张 4xx……）。
//
// 表单的地址在页面内容里，写的是内容 token。顶层页面这么一提交，那个 token 就进了地址栏，而它是罐子的钥匙
// （preview-access.ts 顶部）。GET 换一条道再走一遍就行；POST 不行，再走一遍就是再提交一次，何况跨站的 POST 带不回
// 认领 cookie，换了道也认不出是谁。所以 POST 照走内容那条道、只交给应用一次，应答不直接给浏览器，先扣在手里，
// 让浏览器用 GET 到地址栏那条道上来取。应答是什么类型、什么状态都一样扣，连我们自己回的「连接不上」也是。
//
// 取的时候凭两样：一张一次性的票（写在地址的查询里），和这张凭证的认领 cookie。票用过就作废，留在地址栏里也开不了
// 什么；HTML 页面由桥接脚本在开屏第一件事里抹掉它。取过之后刷新是普通的 GET，不会重复提交。
import { randomBytes } from "node:crypto";
import type { PreviewGrant } from "./preview-access.js";

const TICKET = "navi_posted";
/** 永远拼在查询的最后，所以抹掉它不会碰到应用自己的参数。桥接脚本用同一条（preview-proxy-rewrite.ts）。 */
export const POSTED_TICKET = `[?&]${TICKET}=([a-f0-9]{32})`;
const AT_END = new RegExp(`${POSTED_TICKET}$`);
/** 浏览器收到 303 马上就来取；等不来的（关了页面、没收下 cookie）到点就扔。 */
const KEEP_MS = 60_000;

/** 同时扣着的上限，多了就扔最早的。 */
const HELD_LIMIT = 100;

const held = new Map<string, { grant: PreviewGrant; response: Response; timer: ReturnType<typeof setTimeout> }>();

/**
 * 这个 POST 是不是在开一个页面。`top` = 顶层页面；`unsure` = 是在开页面，但分不清顶层还是 iframe：明文 + 局域网收不到
 * `Sec-Fetch-*`，那里靠 `Upgrade-Insecure-Requests` 认（浏览器只在开页面时发，脚本发的请求没有）。
 */
export function postedPage(method: string, header: (name: string) => string | undefined): "top" | "unsure" | null {
  if (method !== "POST") return null;
  const dest = header("sec-fetch-dest");
  if (dest) return dest === "document" ? "top" : null;
  return header("upgrade-insecure-requests") === "1" && (header("accept") ?? "").includes("text/html") ? "unsure" : null;
}

/** 把票从查询里拆出来：应用不该看见它。 */
export function splitTicket(search: string): { ticket: string | null; search: string } {
  const match = AT_END.exec(search);
  return match ? { ticket: match[1]!, search: search.slice(0, match.index) } : { ticket: null, search };
}

/** 不会变成一页的应答：应用自己跳走的（跳到的那个 GET 会换道），和没有正文、页面停在原地的。 */
const opensNothing = (response: Response): boolean =>
  [204, 205].includes(response.status) || ([301, 302, 303, 307, 308].includes(response.status) && response.headers.has("location"));

/**
 * 扣下应答，回一个让浏览器来取的。`nav`、`content` 是同一个地址在两条道上的写法。分不清是不是顶层时回一小页，
 * 让它自己看：顶层的去地址栏那条道；iframe 没有地址栏，留在内容那条道（换过去带不回认领 cookie，应答就取不到了）。
 */
export function handOver(kind: "top" | "unsure", grant: PreviewGrant, response: Response, to: { nav: string; content: string }, safety: Record<string, string>): Response {
  if (opensNothing(response)) return response;
  const ticket = randomBytes(16).toString("hex");
  const timer = setTimeout(() => discard(ticket), KEEP_MS);
  timer.unref();
  // 页面最后落在 `nav` 那条道上，它的 CSP 要两条都放行。
  for (const [name, value] of Object.entries(safety)) response.headers.set(name, value);
  if (held.size >= HELD_LIMIT) discard(held.keys().next().value!);
  held.set(ticket, { grant, response, timer });
  const withTicket = (address: string) => `${address}${address.includes("?") ? "&" : "?"}${TICKET}=${ticket}`;
  if (kind === "top") return new Response(null, { status: 303, headers: { ...safety, location: withTicket(to.nav) } });
  const script = `location.replace(top === self ? ${JSON.stringify(withTicket(to.nav))} : ${JSON.stringify(withTicket(to.content))})`;
  return new Response(`<!doctype html><script>${script.replaceAll("<", "\\u003c")}</script>`, { headers: { ...safety, "content-type": "text/html; charset=utf-8" } });
}

function discard(ticket: string): void {
  const kept = held.get(ticket);
  if (kept) void takePosted(ticket, kept.grant)?.body?.cancel().catch(() => {});
}

/** 凭票取走，只有一次。是不是本人、此刻还能不能看，由调用方先验过。 */
export function takePosted(ticket: string, grant: PreviewGrant): Response | null {
  const kept = held.get(ticket);
  if (!kept || kept.grant !== grant) return null;
  held.delete(ticket);
  clearTimeout(kept.timer);
  return kept.response;
}
