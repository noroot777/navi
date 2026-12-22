// Hub 发页面（docs/hub.md 3.4、5.2、5.3、第 8 节）：`/`、`/_hub/web/*`、`/assets/*` 和其余 SPA 路径一律从产物仓库出，
// 按「网址指明的那台本机此刻报的是哪份前端」挑。Hub 从不把本机的非 `/api` 路径转给浏览器。
//
//  · 没登录、或者登录了还没绑本机：发 Hub 自带的那份前端（随 Hub 安装，boot-hub.ts 收进仓库），登录页和
//    「绑定本机」在里面。
//  · 名下好几台而网址没说是哪台、或者指的那台不在名下：web-machine.ts（跳到上次那台 / 选一台 / 说清楚）。
//  · 绑了、本机在线：发本机那份，盖上机器编号的 meta。发 `index.html` 前经隧道向本机取一份页面文档，只抬下真人动作凭据那个
//    meta（顺带读到本机此刻那份的指纹），文档其余内容一律丢掉 —— 那是本机的代码，Hub 不用。
//  · 绑了、本机不在线：Hub 自己的一页「你的 Navi 不在线」。
//  · 仓库里没有本机那份：5.3 的几种提示页。
//  · 名下好几台、而那台的前端还不会给请求带编号（index.html 里没有 HUB_MACHINE_AWARE_META）：发出去它的每个
//    请求都会被拒，所以不发，直接说那台电脑上的 Navi 要升级。名下只有一台时不看这个，照发。
//
// 页面一律不发永久缓存：`no-cache` + 以内容 sha256 为值的 ETag（理由见 5.2「发页面的规则」）。index.html
// 每次盖的凭据都不一样，不带 ETag。
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Hono } from "hono";
import { HUMAN_ACTION_TOKEN_META } from "@navi/shared/human-action";
import { HUB_MACHINE_AWARE_META, HUB_MACHINE_META, hubMachineId, isOfficialVersion, readHubMachine, withHubMachine } from "@navi/shared/hub";
import { carriesPageMeta, readPageMeta } from "@navi/shared/page-meta";
import { WEB_HASH_META } from "@navi/shared/web-identity";
import { stampWebHash } from "../web-build.js";
import type { BindingRow } from "./bindings.js";
import { tunnelExchange } from "./forward.js";
import { machineName, pickMachine } from "./machine-pick.js";
import { signedIn } from "./routes.js";
import type { TunnelEntry, TunnelRegistry } from "./tunnel-registry.js";
import type { OfficialFetcher, OfficialState } from "./web-fetch.js";
import type { StoredBuild, WebStore } from "./web-store.js";
import { HTML_TYPE, addressedFile, isAssetPath, noSuchFile, ownAddresses, storedFile } from "./web-files.js";
import { choosePage, lastMachine, otherMachines, redirectToMachine, rememberMachine, unknownMachinePage, when } from "./web-machine.js";
import { escapeHtml, messagePage } from "./message-page.js";
import { hubPreviewUrl } from "./settings.js";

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

/** `previewOrigin`：配好的预览域名，工作台要把预览放进 iframe；没配是空串。 */
export const pageCsp = (scriptHashes: string[], previewOrigin = ""): string => [
  "default-src 'self'", `script-src 'self'${scriptHashes.map((hash) => ` ${hash}`).join("")}`, "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:", "connect-src 'self'", `frame-src 'self'${previewOrigin ? ` ${previewOrigin}` : ""}`, "object-src 'none'", "base-uri 'none'",
  "form-action 'self'", "frame-ancestors 'none'",
].join("; ");

/** 盖一个 meta。内容是本机给的数据，按属性转义后插进去 —— 插进去的是数据，不是代码。 */
function stampMeta(html: string, name: string, content: string): string {
  return html.replace("</head>", `<meta name="${name}" content="${escapeHtml(content)}"></head>`);
}

/** `machine`：这一页属于哪台机器，盖成 meta 给前端认，并记作「上次看的那台」。 */
async function sendIndex(store: WebStore, build: StoredBuild, stamp: { token?: string | null; machine?: BindingRow | null; remember?: boolean } = {}): Promise<Response> {
  const html = ownAddresses(readFileSync(store.filePath(build, "index.html"), "utf8"), build);
  const csp = pageCsp(scriptHashesOf(build.webHash, html), await hubPreviewUrl());
  let body = stampWebHash(html, build.webHash);
  if (stamp.token) body = stampMeta(body, HUMAN_ACTION_TOKEN_META, stamp.token);
  if (stamp.machine) body = stampMeta(body, HUB_MACHINE_META, hubMachineId(stamp.machine.fingerprint));
  void store.noteUsed(build.webHash);
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": HTML_TYPE, "cache-control": "no-cache", "content-security-policy": csp,
      "x-content-type-options": "nosniff", "referrer-policy": "same-origin",
      ...(stamp.machine && stamp.remember ? { "set-cookie": rememberMachine(stamp.machine) } : {}),
    },
  });
}

/** 这份前端会不会给每个请求带机器编号。 */
const machineAware = (store: WebStore, build: StoredBuild): boolean =>
  carriesPageMeta(readFileSync(store.filePath(build, "index.html"), "utf8"), HUB_MACHINE_AWARE_META);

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

/** 提示页里怎么叫这台机器：名下只有一台时就是「你的 Navi」。 */
const naviOf = (binding: BindingRow, several: boolean): string => several ? `「${machineName(binding)}」上的 Navi` : "你的 Navi";

function offlinePage(binding: BindingRow, several: boolean, others: string): Response {
  // 带上编号：「我的账号」里说的、解绑的就是这一台。
  const account = withHubMachine(`/${HUB_PAGE}`, hubMachineId(binding.fingerprint));
  const there = several ? "那台" : "自己";
  const body = binding.lastSeenAt
    ? `上次在线是 ${when(binding.lastSeenAt)}${binding.lastVersion ? `（版本 ${escapeHtml(binding.lastVersion)}）` : ""}。在${there}电脑上打开 Navi，它会自动连回来。`
    : `它还从没连上来过。在${there}电脑上打开 Navi，它会自动连上。`;
  return messagePage({ title: `${naviOf(binding, several)} 不在线`, body: `<p>${body}换了电脑、要解绑：<a href="${escapeHtml(account)}">我的账号</a>。</p>${others}`, refreshSeconds: 10 });
}

function upgradePage(binding: BindingRow, version: string, others: string): Response {
  return messagePage({
    title: `${naviOf(binding, true)} 要升级`,
    body: `<p>它现在是 ${escapeHtml(version)}，这个版本的页面还不支持一个账号绑多台电脑。在那台电脑上把 Navi 升级到最新版，这一页会自动打开。</p>${others}`,
    refreshSeconds: 10,
  });
}

/** 5.3：本机报来的那份 Hub 手里没有。 */
async function missingPage(deps: HubSpaDeps, entry: { version: string; webHash: string }, admin: boolean, navi: string, others: string): Promise<Response> {
  const version = escapeHtml(entry.version);
  const short = escapeHtml(entry.webHash.slice(0, 12));
  const official: OfficialState | null = await deps.fetcher.ensure(entry);
  // 官方版本、内容对得上却还没取到：刚好在这一刻下载完。马上再来一次就有了。
  const justArrived = official === null && isOfficialVersion(entry.version);
  if (official?.state === "pending" || justArrived) {
    return messagePage({
      title: `正在准备 ${entry.version} 的页面`,
      body: `<p>这台 Hub 第一次见到这个版本，正在从发布地址下载对应的页面，几秒后自动刷新。</p>${others}`,
      refreshSeconds: justArrived ? 1 : 3,
    });
  }
  const admins = await deps.admins();
  const adminNames = escapeHtml(admins.join("、") || "管理员");
  if (official?.state === "failed") {
    const command = `navi hub import-web navi-web-${version}.tar.gz`;
    return messagePage({
      title: `这台 Hub 还没有 ${entry.version} 的页面`,
      body: `<p>从发布地址下载失败：${escapeHtml(official.error)}。` +
        (admin
          ? `你可以把官方的前端包下载下来传到服务器上，再执行：<code>${command}</code>`
          : `请管理员（${adminNames}）把官方的前端包传到服务器上导入：<code>${command}</code>`) + `</p>${others}`,
      refreshSeconds: 60,
    });
  }
  const why = official?.state === "mismatch" ? `它和官方 ${version} 版的页面内容不一样（多半是自己构建、沿用了官方版本号）。` : "";
  return messagePage({
    title: `${navi} 是自己构建的版本`,
    body: `<p>版本 ${version}，页面指纹 ${short}。${why}Hub 只发它自己保存的页面代码，不从你的电脑取。` +
      (admin
        ? "在你电脑上的 Navi 里点 设置 → Hub →「把这份前端传到 Hub」，传完这一页自己会刷新。也可以导出前端包传到服务器上，执行：" +
          "<code>navi hub import-web --allow-unsigned &lt;文件&gt;</code>"
        : `请管理员（${adminNames}）导入这份前端：在你电脑上的 Navi 里点 设置 → Hub →「导出前端包」交给他。`) + `</p>${others}`,
    refreshSeconds: 10,
  });
}

function noBundledWeb(): Response {
  return messagePage({ title: "这台 Hub 没有自带前端", body: "<p>装好的 Navi 里缺了 web/dist 或它的构建身份（web/build-manifest.json）。重新解开发布包，或在源码检出里执行 <code>npm -w web run build</code> 后重启。</p>" });
}

export function mountHubSpa(app: Hono, deps: HubSpaDeps): void {
  app.get("/*", async (c) => {
    let rel: string;
    try {
      rel = decodeURIComponent(new URL(c.req.url).pathname).replace(/^\/+/, "");
    } catch {
      return c.notFound();
    }
    const addressed = addressedFile(c, deps.store, rel);
    if (addressed) return addressed;
    const own = deps.store.resolve(deps.bundledHash());
    const me = signedIn(c);
    const pick = me ? await pickMachine(me.userId, readHubMachine(new URL(c.req.url).search)) : null;
    // Hub 自己那几页（`/hub`：我的账号、绑定本机、用户）一律发 Hub 自带的那份前端，不看本机：本机不在线、或者
    // 那台电脑丢了，换电脑和解绑都只能在这里做。账号这一摊的接口全由 Hub 自己答，和本机是哪个版本无关。
    if (rel === HUB_PAGE || rel === `${HUB_PAGE}/`) {
      return own ? sendIndex(deps.store, own, { machine: pick?.kind === "ok" ? pick.binding : null }) : noBundledWeb();
    }
    // 真文件不挑在不在线：页面已经开着、本机刚掉线，它要懒加载的 chunk 照样发。
    const machines = (pick?.machines ?? []).map((binding) => ({
      binding, webHash: deps.registry.peek(binding.userId, binding.fingerprint)?.webHash ?? binding.lastWebHash,
    }));
    const file = storedFile(c, deps.store, rel, own, machines, HUB_PAGE);
    if (file) return file;
    if (isAssetPath(rel)) return noSuchFile();

    if (!me || !pick || pick.kind === "unbound") return own ? sendIndex(deps.store, own) : noBundledWeb();
    if (pick.kind === "unknown") return unknownMachinePage(deps.registry, pick.machines);
    if (pick.kind === "unspecified") {
      const last = lastMachine(c, pick.machines);
      return last ? redirectToMachine(c, last) : choosePage(c, deps.registry, pick.machines);
    }
    const { binding } = pick;
    const several = pick.machines.length > 1;
    const others = otherMachines(deps.registry, pick.machines, binding);
    const entry = await deps.registry.online(me.userId, binding.fingerprint);
    if (!entry) return offlinePage(binding, several, others);
    entry.suspect();
    const ticket = deps.registry.identityTicket(entry);
    const doc = await borrowDocument(entry);
    if (doc.webHash) await deps.registry.adoptPageHash(entry, doc.webHash, ticket);
    // 发哪一份、缺了怎么解释，用同一份快照：等的工夫里 entry 可能又被心跳改过，两处各读一次会对不上。
    const want = { version: entry.version, webHash: entry.webHash };
    const build = deps.store.resolve(want.webHash);
    if (!build) return missingPage(deps, want, me.admin, naviOf(binding, several), others);
    if (several && !machineAware(deps.store, build)) return upgradePage(binding, want.version, others);
    return sendIndex(deps.store, build, { token: doc.token, machine: binding, remember: true });
  });
}
