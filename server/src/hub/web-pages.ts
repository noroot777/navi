// Hub 发页面（docs/hub.md 3.4、5.2、5.3、第 8 节）：`/`、`/assets/*` 和其余 SPA 路径一律从产物仓库出，
// 按「这个人的本机此刻报的是哪份前端」挑。Hub 从不把本机的非 `/api` 路径转给浏览器。
//
//  · 没登录、或者登录了还没绑本机：发 Hub 自带的那份前端（随 Hub 安装，boot-hub.ts 收进仓库），登录页和
//    「绑定本机」在里面。
//  · 绑了、本机在线：发本机那份。发 `index.html` 前经隧道向本机取一份页面文档，只抬下真人动作凭据那个
//    meta（顺带读到本机此刻那份的指纹），文档其余内容一律丢掉 —— 那是本机的代码，Hub 不用。
//  · 绑了、本机不在线：Hub 自己的一页「你的 Navi 不在线」。
//  · 仓库里没有本机那份：5.3 的几种提示页。
//
// 页面一律不发永久缓存：`no-cache` + 以内容 sha256 为值的 ETag（理由见 5.2「发页面的规则」）。index.html
// 每次盖的凭据都不一样，不带 ETag。
import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { extname } from "node:path";
import { Readable } from "node:stream";
import type { Context, Hono } from "hono";
import { HUMAN_ACTION_TOKEN_META } from "@navi/shared/human-action";
import { isOfficialVersion } from "@navi/shared/hub";
import { readPageMeta } from "@navi/shared/page-meta";
import { WEB_HASH_META } from "@navi/shared/web-identity";
import { stampWebHash } from "../web-build.js";
import { bindingOfUser, type BindingRow } from "./bindings.js";
import { tunnelExchange } from "./forward.js";
import { signedIn } from "./routes.js";
import type { TunnelEntry, TunnelRegistry } from "./tunnel-registry.js";
import type { OfficialFetcher, OfficialState } from "./web-fetch.js";
import type { StoredBuild, WebStore } from "./web-store.js";
import { escapeHtml, messagePage } from "./message-page.js";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
};

/** 取本机页面文档的超时：页面等不起 —— 取不到就不盖凭据（用户按那几个真人专属开关时会如实 403）。 */
const BORROW_TIMEOUT_MS = 2_000;

export type HubSpaDeps = {
  store: WebStore;
  registry: TunnelRegistry;
  fetcher: OfficialFetcher;
  /** Hub 自带那份前端的指纹，没有是 null。 */
  bundledHash: () => string | null;
  /** 能登录的管理员（给「请管理员（名字）导入」那句话）。 */
  admins: () => Promise<string[]>;
};

// ── 页面文档的 CSP（3.4）──────────────────────────────────────────────────────
const inlineScriptHashes = new Map<string, string[]>();

/** index.html 里的内联脚本：导入时就定了，按 webHash 缓存。CSP 里只放这几个 hash，别的内联脚本一律不跑。 */
function scriptHashesOf(webHash: string, html: string): string[] {
  const cached = inlineScriptHashes.get(webHash);
  if (cached) return cached;
  const hashes: string[] = [];
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\bsrc\s*=/i.test(match[1]!)) continue;
    hashes.push(`'sha256-${createHash("sha256").update(match[2]!, "utf8").digest("base64")}'`);
  }
  inlineScriptHashes.set(webHash, hashes);
  return hashes;
}

export const pageCsp = (scriptHashes: string[]): string => [
  "default-src 'self'", `script-src 'self'${scriptHashes.map((hash) => ` ${hash}`).join("")}`, "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:", "connect-src 'self'", "frame-src 'self'", "object-src 'none'", "base-uri 'none'",
  "form-action 'self'", "frame-ancestors 'none'",
].join("; ");

/** 盖一个 meta。内容是本机给的数据，按属性转义后插进去 —— 插进去的是数据，不是代码。 */
function stampMeta(html: string, name: string, content: string): string {
  return html.replace("</head>", `<meta name="${name}" content="${escapeHtml(content)}"></head>`);
}

function sendIndex(store: WebStore, build: StoredBuild, token: string | null): Response {
  const html = readFileSync(store.filePath(build, "index.html"), "utf8");
  const csp = pageCsp(scriptHashesOf(build.webHash, html));
  let body = stampWebHash(html, build.webHash);
  if (token) body = stampMeta(body, HUMAN_ACTION_TOKEN_META, token);
  void store.noteUsed(build.webHash);
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": MIME[".html"]!, "cache-control": "no-cache", "content-security-policy": csp,
      "x-content-type-options": "nosniff", "referrer-policy": "same-origin",
    },
  });
}

/** 这份产物里有没有这个文件。`files` 是 JSON 解出来的普通对象，`files["constructor"]` 这类继承来的成员不算。 */
const hasFile = (build: StoredBuild | null | undefined, rel: string): build is StoredBuild => !!build && Object.hasOwn(build.files, rel);

function sendFile(c: Context, store: WebStore, build: StoredBuild, rel: string): Response {
  const etag = `"${build.files[rel]}"`;
  const headers: Record<string, string> = { "cache-control": "no-cache", etag, "x-content-type-options": "nosniff" };
  void store.noteUsed(build.webHash);
  if (c.req.header("if-none-match") === etag) return new Response(null, { status: 304, headers });
  const stream = Readable.toWeb(createReadStream(store.filePath(build, rel))) as ReadableStream<Uint8Array>;
  return new Response(stream, { status: 200, headers: { ...headers, "content-type": MIME[extname(rel)] ?? "application/octet-stream" } });
}

/**
 * `/assets/*` 先在这个人当前那一份里找，找不到再按文件名在全部版本里找：本机升级后，还开着的旧页面懒加载
 * 旧 chunk 不至于 404。只在这个路径全仓库只有一种内容时才跨版本兜底，有歧义就不猜。
 */
function sendAsset(c: Context, store: WebStore, webHash: string | null, rel: string): Response {
  const own = store.resolve(webHash);
  if (hasFile(own, rel)) return sendFile(c, store, own, rel);
  const owner = store.resolve(store.assetOwner(rel));
  if (hasFile(owner, rel)) return sendFile(c, store, owner, rel);
  return new Response("Not Found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}

/** 发某一份前端：真文件发文件，别的 SPA 路径都是 index.html。 */
function sendBuild(c: Context, store: WebStore, build: StoredBuild, rel: string, token: string | null): Response {
  if (rel.startsWith("assets/")) return sendAsset(c, store, build.webHash, rel);
  if (rel && rel !== "index.html" && hasFile(build, rel)) return sendFile(c, store, build, rel);
  return sendIndex(store, build, token);
}

/**
 * 经隧道向本机取一份页面文档，只读出凭据和指纹那两个 meta。是 Hub 自己发起的内部请求，不是把本机的页面转给
 * 浏览器。凭据不另卡格式（3.4：格式对不对由本机消费时判，这里再写一份迟早和发凭据那一处对不上），盖进去时
 * 按属性转义（stampMeta），插进去的只能是数据。
 */
async function borrowDocument(entry: TunnelEntry): Promise<{ token: string | null; webHash: string | null }> {
  try {
    const reply = await tunnelExchange(entry, { method: "GET", path: "/", headers: { accept: "text/html" }, timeoutMs: BORROW_TIMEOUT_MS });
    if (reply.status !== 200) return { token: null, webHash: null };
    const html = reply.body.toString("utf8");
    return { token: readPageMeta(html, HUMAN_ACTION_TOKEN_META) || null, webHash: readPageMeta(html, WEB_HASH_META) || null };
  } catch {
    return { token: null, webHash: null };
  }
}

/** Hub 自己那几页的路径（web/src/auth/AuthGate.tsx 认同一条）。 */
const HUB_PAGE = "hub";

const when = (iso: string): string => `<time datetime="${escapeHtml(iso)}">${escapeHtml(iso.slice(0, 16).replace("T", " "))} UTC</time>`;

function offlinePage(binding: BindingRow): Response {
  const body = binding.lastSeenAt
    ? `上次在线是 ${when(binding.lastSeenAt)}${binding.lastVersion ? `（版本 ${escapeHtml(binding.lastVersion)}）` : ""}。在自己电脑上打开 Navi，它会自动连回来。`
    : "它还从没连上来过。在自己电脑上打开 Navi，它会自动连上。";
  return messagePage({ title: "你的 Navi 不在线", body: `${body}换了电脑、要解绑：<a href="/${HUB_PAGE}">我的账号</a>。`, refreshSeconds: 10 });
}

/** 5.3：本机报来的那份 Hub 手里没有。 */
async function missingPage(deps: HubSpaDeps, entry: { version: string; webHash: string }, admin: boolean): Promise<Response> {
  const version = escapeHtml(entry.version);
  const short = escapeHtml(entry.webHash.slice(0, 12));
  const official: OfficialState | null = await deps.fetcher.ensure(entry);
  // 官方版本、内容对得上却还没取到：刚好在这一刻下载完。马上再来一次就有了。
  const justArrived = official === null && isOfficialVersion(entry.version);
  if (official?.state === "pending" || justArrived) {
    return messagePage({
      title: `正在准备 ${entry.version} 的页面`,
      body: "这台 Hub 第一次见到这个版本，正在从发布地址下载对应的页面，几秒后自动刷新。",
      refreshSeconds: justArrived ? 1 : 3,
    });
  }
  const admins = await deps.admins();
  const adminNames = escapeHtml(admins.join("、") || "管理员");
  if (official?.state === "failed") {
    const command = `navi hub import-web navi-web-${version}.tar.gz`;
    return messagePage({
      title: `这台 Hub 还没有 ${entry.version} 的页面`,
      body: `从发布地址下载失败：${escapeHtml(official.error)}。` +
        (admin
          ? `你可以把官方的前端包下载下来传到服务器上，再执行：<code>${command}</code>`
          : `请管理员（${adminNames}）把官方的前端包传到服务器上导入：<code>${command}</code>`),
      refreshSeconds: 60,
    });
  }
  const why = official?.state === "mismatch" ? `它和官方 ${version} 版的页面内容不一样（多半是自己构建、沿用了官方版本号）。` : "";
  return messagePage({
    title: "你的 Navi 是自己构建的版本",
    body: `版本 ${version}，页面指纹 ${short}。${why}Hub 只发它自己保存的页面代码，不从你的电脑取。` +
      (admin
        ? "在你电脑上的 Navi 里点 设置 → Hub →「把这份前端传到 Hub」，传完这一页自己会刷新。也可以导出前端包传到服务器上，执行：" +
          "<code>navi hub import-web --allow-unsigned &lt;文件&gt;</code>"
        : `请管理员（${adminNames}）导入这份前端：在你电脑上的 Navi 里点 设置 → Hub →「导出前端包」交给他。`),
    refreshSeconds: 10,
  });
}

function noBundledWeb(): Response {
  return messagePage({ title: "这台 Hub 没有自带前端", body: "装好的 Navi 里缺了 web/dist 或它的构建身份（web/build-manifest.json）。重新解开发布包，或在源码检出里执行 <code>npm -w web run build</code> 后重启。" });
}

export function mountHubSpa(app: Hono, deps: HubSpaDeps): void {
  app.get("/*", async (c) => {
    let rel: string;
    try {
      rel = decodeURIComponent(new URL(c.req.url).pathname).replace(/^\/+/, "");
    } catch {
      return c.notFound();
    }
    const own = deps.store.resolve(deps.bundledHash());
    // Hub 自己那几页（`/hub`：我的账号、绑定本机、用户）一律发 Hub 自带的那份前端，不看本机：本机不在线、或者
    // 那台电脑丢了，换电脑和解绑都只能在这里做。账号这一摊的接口全由 Hub 自己答，和本机是哪个版本无关。
    if (rel === HUB_PAGE || rel === `${HUB_PAGE}/`) return own ? sendIndex(deps.store, own, null) : noBundledWeb();
    const me = signedIn(c);
    const binding = me ? await bindingOfUser(me.userId) : null;
    if (!me || !binding) return own ? sendBuild(c, deps.store, own, rel, null) : rel.startsWith("assets/") ? sendAsset(c, deps.store, null, rel) : noBundledWeb();

    const entry = await deps.registry.online(me.userId);
    if (!entry) {
      // 页面已经开着、本机刚掉线：它要懒加载的 chunk 照样发（按文件名在全部版本里找）。
      if (rel.startsWith("assets/")) return sendAsset(c, deps.store, null, rel);
      return offlinePage(binding);
    }
    entry.suspect();
    if (rel.startsWith("assets/")) return sendAsset(c, deps.store, entry.webHash, rel);
    const current = deps.store.resolve(entry.webHash);
    if (rel && rel !== "index.html" && hasFile(current, rel)) return sendFile(c, deps.store, current, rel);
    const ticket = deps.registry.identityTicket(entry);
    const doc = await borrowDocument(entry);
    if (doc.webHash) await deps.registry.adoptPageHash(entry, doc.webHash, ticket);
    // 发哪一份、缺了怎么解释，用同一份快照：等的工夫里 entry 可能又被心跳改过，两处各读一次会对不上。
    const want = { version: entry.version, webHash: entry.webHash };
    const build = deps.store.resolve(want.webHash);
    if (build) return sendIndex(deps.store, build, doc.token);
    return missingPage(deps, want, me.admin);
  });
}
