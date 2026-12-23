// 任务做出来的网页（本机 task-page.ts）经 Hub 打开时，页面引用的样式、脚本、图片和字体（docs/hub.md 3.5）。
//
// 网页被 CSP sandbox 关在不透明源里，它发的请求都算跨站：不带 Hub 的登录 cookie，相对地址里也没有 `?machine=`。
// 所以这里在登录闸之前接一道：地址里带着写明机器的令牌的，凭令牌归到那台本机，令牌有没有效由本机判。
//
// 页面脚本读得到自己的地址，令牌可能被它带出去，因此只放页面引用得到的那几类文件，别的照旧要登录：
//  · 在顶层打开（新标签页、别人发来的链接）要登录，而且那台得在他名下（forward-routes.ts）；
//  · 数据、文本、没有扩展名的文件（`.json`、`.env`、`.md`……）一律要登录。
import { extname } from "node:path/posix";
import type { Hono } from "hono";
import { parseHubPagePath } from "../page-token.js";
import { activeBindingByMachine } from "./bindings.js";
import { forwardToTunnel } from "./forward.js";
import { opensPage } from "./preview-host.js";
import type { TunnelRegistry } from "./tunnel-registry.js";

const PAGE_FILES = new Set([
  ".html", ".htm", ".css", ".js", ".mjs",
  ".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".bmp", ".ico",
  ".mp4", ".webm", ".mov", ".mp3", ".wav", ".m4a", ".ogg",
  ".woff", ".woff2", ".ttf", ".otf",
]);

const say = (status: number, text: string): Response =>
  new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } });

export function mountPageHost(app: Hono, registry: TunnelRegistry): void {
  app.on(["GET", "HEAD"], "/api/tasks/:id/page/*", async (c, next) => {
    const page = parseHubPagePath(new URL(c.req.url).pathname);
    if (!page || !PAGE_FILES.has(extname(page.file).toLowerCase()) || opensPage(c.req.raw)) return next();
    const binding = await activeBindingByMachine(page.machine);
    if (!binding) return say(404, "这个网页的地址已失效，从任务里重新打开这个文件。");
    const entry = await registry.online(binding.userId, binding.fingerprint);
    return entry ? forwardToTunnel(entry, c.req.raw) : say(503, "这个网页所在的那台电脑不在线。在那台电脑上打开 Navi，等它连回来再重新打开。");
  });
}
