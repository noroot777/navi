// 页面：web/dist 的单页应用（两种装配都发）和手机预览（只有 work 装配发）。
// 必须挂在 /api 之后、作为最后的兜底。
import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, extname, normalize, sep } from "node:path";
import type { Context, Hono } from "hono";
import { stampHumanActionToken } from "./auth/human-action-token.js";
import { WEB_ROOT, pageWebHash, stampWebHash } from "./web-build.js";
import { CODE_DIR } from "./paths.js";

// 路径按代码目录解析，跟 cwd 无关（WEB_ROOT 缺省就是代码根下的 web/，见 web-build.ts）。
const WEB_DIST = join(WEB_ROOT, "dist");
const hasWebBuild = existsSync(join(WEB_DIST, "index.html"));

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

// ── 手机预览(桌面端)──────────────────────────────────────────────────────────
// mobile(Expo)用 `npm run build:mobile`(= expo export -p web)出的静态站,同源挂在
// :4317 的 /mobile/app/ 下;再用 /mobile 一个手机外框页 iframe 套住它 —— 电脑浏览器里
// 点着看手机 app,不用开真机。同源 → 预览里的 app 直接连本机 :4317 拿数据(mobile
// config.ts 在 web 下默认用 location.origin)。app.json experiments.baseUrl="/mobile/app"
// 让导出资源路径落在这个子前缀下。改了 mobile 代码要重新 build:mobile 再刷新。
// 必须注册在下方 web/dist 的 "/*" catch-all 之前,否则被 SPA 兜底截走。
const MOBILE_DIST = join(CODE_DIR, "mobile", "dist");
const hasMobile = existsSync(join(MOBILE_DIST, "index.html"));
const mobileMiss = "手机预览还没构建 —— 在仓库根跑 `npm run build:mobile` 生成 mobile/dist 后刷新。";

// 手机外框页:设备尺寸切换 + 刷新/首页,iframe 与本页同源所以能直接控制它。
const PHONE_FRAME = `<!doctype html><html><head><meta charset=utf-8>
<meta name=viewport content="width=device-width,initial-scale=1"><title>Navi · 手机预览</title>
<style>
:root{--bg:#0C0E12;--panel:#161A20;--line:#2A2F38;--ink:#E6E9EE;--muted:#8B92A0;--accent:#5EE6C5}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;background:radial-gradient(1200px 800px at 50% -10%,#12161d,#0C0E12);color:var(--ink);
font:14px/1.5 -apple-system,system-ui,"Segoe UI",sans-serif;display:flex;flex-direction:column;align-items:center;gap:18px;padding:24px}
header{display:flex;align-items:center;gap:12px;flex-wrap:wrap;justify-content:center}
h1{font-size:16px;font-weight:600;margin:0;letter-spacing:.3px}
.seg{display:flex;background:var(--panel);border:1px solid var(--line);border-radius:10px;overflow:hidden}
.seg button{background:transparent;border:0;color:var(--muted);padding:7px 12px;font:inherit;cursor:pointer}
.seg button.on{background:#1E232B;color:var(--ink)}
.btn{background:var(--panel);border:1px solid var(--line);color:var(--ink);padding:7px 12px;border-radius:10px;cursor:pointer;font:inherit}
.btn:hover{border-color:#3a4250}
.phone{position:relative;background:#000;border-radius:44px;padding:12px;box-shadow:0 30px 80px rgba(0,0,0,.55),0 0 0 1px #222 inset}
.phone::before{content:"";position:absolute;top:14px;left:50%;transform:translateX(-50%);width:118px;height:26px;background:#000;border-radius:0 0 16px 16px;z-index:2}
iframe{display:block;border:0;border-radius:32px;background:var(--bg);width:390px;height:844px}
.hint{color:var(--muted);font-size:12px;max-width:480px;text-align:center}
.hint code{color:var(--accent);background:#11151b;padding:1px 6px;border-radius:5px}
</style></head><body>
<header><h1>Navi · 手机预览</h1>
<div class="seg" id="sizes"></div>
<button class="btn" onclick="reloadVp()">↻ 刷新</button>
<button class="btn" onclick="homeVp()">⌂ 首页</button></header>
<div class="phone"><iframe id="vp" src="/mobile/app/"></iframe></div>
<p class="hint">改了 mobile 代码后,仓库根跑 <code>npm run build:mobile</code> 重新构建,再点 ↻ 刷新。数据来自本机 :4317。</p>
<script>
var sizes=[['iPhone',390,844],['Pro Max',430,932],['小屏',360,780],['Android',412,915]];
var vp=document.getElementById('vp'),seg=document.getElementById('sizes');
function pick(i){var s=sizes[i];vp.style.width=s[1]+'px';vp.style.height=s[2]+'px';
[].forEach.call(seg.children,function(b,j){b.className=j===i?'on':''})}
function reloadVp(){try{vp.contentWindow.location.reload()}catch(e){vp.src=vp.src}}
function homeVp(){vp.src='/mobile/app/'}
sizes.forEach(function(s,i){var b=document.createElement('button');b.textContent=s[0];b.onclick=function(){pick(i)};seg.appendChild(b)});
pick(0);
</script></body></html>`;

// 缓存策略:HTML 一律 no-cache(否则浏览器启发式缓存会让用户在 build 后仍拿旧
// index.html → 旧 hash JS,「明明 build 了却看不到新效果」;2026-07-28 实锤过一次)。
// Vite 的 /assets/* 文件名带内容 hash,可以放心 immutable 长缓存。
const cacheHeader = (file: string): string =>
  extname(file) === ".html"
    ? "no-cache"
    : file.includes(`${sep}assets${sep}`)
      ? "public, max-age=31536000, immutable"
      : "no-cache";

async function serveSpa(c: Context, dist: string, rel: string) {
  const candidate = normalize(join(dist, rel));
  // 用 `sep` 而不是写死 `/`:Windows 上 `normalize` 还的是反斜杠,拼 `/` 比前缀恒为假,
  // 于是**每一个** js/css 都判成界外、统统回退 index.html——浏览器按 text/html 收到
  // 一份 HTML 当模块加载,整个前端白屏。判定本身没放松,只是让它在两个平台上都成立。
  const found =
    (candidate === dist || candidate.startsWith(dist + sep)) &&
    existsSync(candidate) &&
    statSync(candidate).isFile();
  // assets/ 下只有带 hash 的构建产物,不存在就是真不存在(多半是开着很久的旧页面在要
  // 一份已被新 build 淘汰的分块)。回 index.html 只会让浏览器拿 HTML 当模块加载,
  // 报一句 MIME 错,把「文件没了」藏起来。
  if (!found && rel.startsWith("assets/")) return c.notFound();
  const file = found ? candidate : join(dist, "index.html");
  const body = await readFile(file);
  if (extname(file) === ".html") {
    // 真人专属动作的凭据**只在交出页面文档这一刻发**(理由与能力边界见
    // auth/human-action-token.ts):页面从 meta 里读走它,发那几个只有用户按得动的开关时
    // 带上。刻意不开一个「领凭据」的 JSON 端点 —— 那等于把「先拿到页面文档」这一步也省掉。
    //
    // 带凭据的文档一律 no-cache(cacheHeader 对 .html 已经是),否则浏览器会把一份用过的
    // 凭据一直端出来,开关就按不动了。
    //
    // 同一时机盖上这份页面是哪份产物（web-build.ts）：前端代码里不编指纹，页面靠它和接口响应头比，
    // 对不上就提示刷新。认的是这份文档的字节，不是此刻磁盘上的身份（构建到一半时两者不是一代）。
    const stamped = stampWebHash(stampHumanActionToken(body.toString("utf8")), pageWebHash(body));
    return c.body(stamped, 200, { "content-type": MIME[".html"]!, "cache-control": "no-cache" });
  }
  return c.body(body, 200, {
    "content-type": MIME[extname(file)] ?? "application/octet-stream",
    "cache-control": cacheHeader(file),
  });
}

const webMiss = "Navi web build not found — run `npm -w web run build`.";

/** `/mobile`、`/mobile/app/*`。注册在 mountSpa 之前，否则被 SPA 兜底截走。 */
export function mountMobilePages(app: Hono): void {
  app.get("/mobile", (c) => (hasMobile ? c.html(PHONE_FRAME) : c.text(mobileMiss, 503)));
  app.get("/mobile/app", (c) => c.redirect("/mobile/app/"));
  app.get("/mobile/app/*", async (c) => {
    if (!hasMobile) return c.text(mobileMiss, 503);
    const rel = decodeURIComponent(new URL(c.req.url).pathname).replace(/^\/mobile\/app\/?/, "");
    const candidate = normalize(join(MOBILE_DIST, rel));
    if (candidate !== MOBILE_DIST && !candidate.startsWith(MOBILE_DIST + sep)) return c.notFound();
    // SPA 兜底:expo-router 的客户端路由路径(非真实文件)回退到 index.html。
    const file = existsSync(candidate) && statSync(candidate).isFile() ? candidate : join(MOBILE_DIST, "index.html");
    const body = await readFile(file);
    return c.body(body, 200, {
      "content-type": MIME[extname(file)] ?? "application/octet-stream",
      "cache-control": cacheHeader(file),
    });
  });
}

export function mountSpa(app: Hono): void {
  app.get("/*", (c) => {
    if (!hasWebBuild) return c.text(webMiss, 503);
    const rel = decodeURIComponent(new URL(c.req.url).pathname).replace(/^\/+/, "");
    return serveSpa(c, WEB_DIST, rel);
  });
}
