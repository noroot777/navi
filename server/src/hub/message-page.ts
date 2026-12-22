// Hub 自己的几张提示页（docs/hub.md 5.3、第 8 节、6.7）：本机不在线、正在准备、缺产物、选一台电脑。它们不属于任何一份前端
// 产物 —— 恰恰是 Hub 发不出前端的时候才用得上 —— 所以是服务端拼的最小 HTML。
//
// `body` 是调用方拼好的可信 HTML（`<p>`、`<ul>` 这类块）：凡是来自本机的字段（机器名、版本号、指纹、错误原文），调用方负责先 escapeHtml。
// 唯一的脚本是把 `<time datetime>` 换成看的人本地的时间（服务器的时区和看的人不一定一样），CSP 只放它的 hash。
import { createHash } from "node:crypto";

export const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

const LOCAL_TIME_SCRIPT = `document.querySelectorAll("time[datetime]").forEach(function (t) {
  var d = new Date(t.getAttribute("datetime")); if (isNaN(d)) return;
  var p = function (n) { return String(n).padStart(2, "0"); };
  t.textContent = p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
});`;
const LOCAL_TIME_HASH = `'sha256-${createHash("sha256").update(LOCAL_TIME_SCRIPT, "utf8").digest("base64")}'`;

const csp = (embeddable: boolean): string => `default-src 'none'; style-src 'unsafe-inline'; script-src ${LOCAL_TIME_HASH}; base-uri 'none'; form-action 'none'; frame-ancestors ${embeddable ? "'self'" : "'none'"}`;

const STYLE = `body{font:15px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;max-width:560px;margin:14vh auto;padding:0 20px;color:#111;background:#fff}
h1{font-size:20px;font-weight:600;margin:0 0 12px}p{margin:0}a{color:inherit}code{background:#f2f2f3;padding:2px 6px;border-radius:4px;word-break:break-all}
ul{list-style:none;margin:20px 0 0;padding:0;border-top:1px solid #e6e6e8}li{display:flex;gap:16px;align-items:center;border-bottom:1px solid #e6e6e8}
li a{flex:1;min-width:0;padding:12px 0;font-weight:500;text-decoration:none;overflow-wrap:anywhere}li a:hover{text-decoration:underline}
li span,small{font-size:13px;font-weight:400;color:#77777d}li span{flex:none}li .on{color:#1a7f45}
@media (prefers-color-scheme:dark){body{background:#151518;color:#e8e8ea}code{background:#222226}ul,li{border-color:#2c2c31}li span,small{color:#96969e}li .on{color:#5cc98a}}`;

/** `embeddable`：Hub 自己的页面能不能把它放进 iframe（工作台里的预览打不开时，话说在预览那一格里）。 */
export function messagePage(input: { title: string; body: string; refreshSeconds?: number; status?: number; embeddable?: boolean }): Response {
  const refresh = input.refreshSeconds ? `<meta http-equiv="refresh" content="${Math.max(1, Math.round(input.refreshSeconds))}">` : "";
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refresh}` +
    `<title>${escapeHtml(input.title)}</title><style>${STYLE}</style></head>` +
    `<body><h1>${escapeHtml(input.title)}</h1>${input.body}<script>${LOCAL_TIME_SCRIPT}</script></body></html>`;
  return new Response(html, {
    status: input.status ?? 503,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": csp(!!input.embeddable), "x-content-type-options": "nosniff" },
  });
}
