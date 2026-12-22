// 从产物仓库里发文件（docs/hub.md 5.2「发页面的规则」）。
//
// 一个账号名下几台电脑的版本可以不同，两份产物里又可能有同名不同内容的文件，所以文件地址里写明是哪一份：
// `/_hub/web/<webHash>/<文件>`。发 index.html 时把入口脚本和样式的地址改成这一种（ownAddresses），脚本里的相对
// import、样式里的相对 url() 以自己的地址为基准，一路都落在同一份里。这种地址只在那一份里找，没有就是 404。
//
// 产物里也有写死成 `/assets/…` 的地址（老版本前端的懒加载和字体）。这时看是谁来要的（Referer，同源请求浏览器一定
// 带着完整地址）：带着上面那种地址的资源、或者说得清是哪台电脑的页面来要，就跳转到那一份里的地址，后面的依赖接着
// 带身份。说不清是谁来要的不跳转：几个候选里只有一种内容才发，有歧义就 404，不挑一个 —— 挑错了页面会拿到另一个
// 版本的代码。
import { createReadStream } from "node:fs";
import { extname } from "node:path";
import { Readable } from "node:stream";
import type { Context } from "hono";
import { HUB_WEB_FILES_PATH, hubMachineId, readHubMachine, stripHubMachine } from "@navi/shared/hub";
import type { BindingRow } from "./bindings.js";
import { escapeHtml } from "./message-page.js";
import type { StoredBuild, WebStore } from "./web-store.js";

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
export const HTML_TYPE = MIME[".html"]!;

export const isAssetPath = (rel: string): boolean => rel.startsWith("assets/");

/** 这份产物里有没有这个文件。`files` 是 JSON 解出来的普通对象，`files["constructor"]` 这类继承来的成员不算。 */
const hasFile = (build: StoredBuild | null | undefined, rel: string): build is StoredBuild => !!build && Object.hasOwn(build.files, rel);

/** 名下一台机器，和它的页面该用哪份前端（在线时是此刻报的，不在线时是最后一次报的）。 */
export type MachineWeb = { binding: BindingRow; webHash: string | null };

const pathOf = (url: URL): string | null => {
  try {
    return decodeURIComponent(url.pathname).replace(/^\/+/, "");
  } catch {
    return null;
  }
};

function refererOf(c: Context): URL | null {
  const raw = c.req.header("referer");
  if (!raw || !URL.canParse(raw)) return null;
  // 只比主机名：Hub 前面有反代时，它交过来的协议和端口都不可信（nginx 的 `$host` 就不带端口）。
  const referer = new URL(raw);
  return referer.hostname === new URL(c.req.url).hostname ? referer : null;
}

/** 一份产物里一个文件的地址。 */
const addressOf = (build: StoredBuild, rel: string): string =>
  `${HUB_WEB_FILES_PATH}${build.webHash}/${rel.split("/").map(encodeURIComponent).join("/")}`;

/** `/_hub/web/<webHash>/<文件>` 拆成哪一份、哪个文件；不是这种地址回 null。`path` 解过码、不带开头的斜杠。 */
function parseAddress(path: string): { webHash: string; rel: string } | null {
  const prefix = HUB_WEB_FILES_PATH.slice(1);
  if (!path.startsWith(prefix)) return null;
  const at = path.indexOf("/", prefix.length);
  return at < 0 ? { webHash: path.slice(prefix.length), rel: "" } : { webHash: path.slice(prefix.length, at), rel: path.slice(at + 1) };
}

/**
 * index.html 里 `<script src>` 和 `<link href>` 指着这份产物里的文件的，改成写明是哪一份的地址。只改开标签里的那个
 * 属性，内联脚本一个字不动（CSP 按它们的 hash 放行）。
 */
export function ownAddresses(html: string, build: StoredBuild): string {
  return html.replace(/<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>|<link\b[^>]*>/gi, (tag) => {
    if (tag.startsWith("<!--")) return tag;
    const end = tag.indexOf(">");
    const open = tag.slice(0, end).replace(/(\s(?:src|href)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i, (whole, name: string, ...values: (string | undefined)[]) => {
      const value = values.slice(0, 3).find((one) => one !== undefined) ?? "";
      const base = "http://page.invalid/";
      if (!URL.canParse(value, base)) return whole;
      const url = new URL(value, base);
      const rel = pathOf(url);
      if (url.origin !== new URL(base).origin || !rel || !hasFile(build, rel)) return whole;
      return `${name}"${escapeHtml(`${addressOf(build, rel)}${url.search}${url.hash}`)}"`;
    });
    return open + tag.slice(end);
  });
}

/** 地址里写明了是哪一份的文件。不是这种地址回 null；那一份或那个文件没有就是 404，不到别的版本里找。 */
export function addressedFile(c: Context, store: WebStore, path: string): Response | null {
  const address = parseAddress(path);
  if (!address) return null;
  const build = store.resolve(address.webHash);
  return address.rel !== "index.html" && hasFile(build, address.rel) ? sendFile(c, store, build, address.rel) : noSuchFile();
}

/** 说得清是谁来要的：`build` 是它的那一份，`strict` 是只认这一份（来要的那个资源就在里面）。 */
type Asker = { build: StoredBuild | null; strict: boolean };

/** 没写明是哪一份的地址，是谁来要的。说不清回 null。`own` 是 Hub 自带的那份。 */
function askerOf(c: Context, store: WebStore, own: StoredBuild | null, machines: MachineWeb[], hubPage: string): Asker | null {
  const ofMachine = (machineId: string): Asker => ({
    build: store.resolve(machines.find((machine) => hubMachineId(machine.binding.fingerprint) === machineId)?.webHash ?? null), strict: false,
  });
  const direct = readHubMachine(new URL(c.req.url).search);
  if (direct !== null) return ofMachine(direct);
  const referer = refererOf(c);
  const from = referer && pathOf(referer);
  if (!referer || from === null) return null;
  const address = parseAddress(from);
  if (address) return { build: store.resolve(address.webHash), strict: true };
  if (from === hubPage || from === `${hubPage}/`) return { build: own, strict: false };
  const named = readHubMachine(referer.search);
  return named ? ofMachine(named) : null;
}

/** 没写明是哪一份的地址：产物里有这个文件就发它（或跳到写明了的地址），没有、或说不清是哪一份回 null。 */
export function storedFile(c: Context, store: WebStore, rel: string, own: StoredBuild | null, machines: MachineWeb[], hubPage: string): Response | null {
  if (!rel || rel === "index.html") return null;
  const asker = askerOf(c, store, own, machines, hubPage);
  if (asker && hasFile(asker.build, rel)) {
    const to = `${addressOf(asker.build, rel)}${stripHubMachine(new URL(c.req.url).search)}`;
    return new Response(null, { status: 307, headers: { location: to, "cache-control": "no-store" } });
  }
  if (asker?.strict) return null;
  if (!asker) {
    const all = machines.length ? machines.map((machine) => store.resolve(machine.webHash)) : [own];
    const found = all.filter((build) => hasFile(build, rel));
    const contents = new Set(found.map((build) => build.files[rel]));
    if (contents.size === 1) return sendFile(c, store, found[0]!, rel);
    if (contents.size > 1) return null;
  }
  // 该有的那几份里都没有：本机升级后，还开着的旧页面来要旧文件。全部版本里只有一种内容才发。
  if (!isAssetPath(rel)) return null;
  const owner = store.resolve(store.assetOwner(rel));
  return hasFile(owner, rel) ? sendFile(c, store, owner, rel) : null;
}

export const noSuchFile = (): Response =>
  new Response("Not Found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

function sendFile(c: Context, store: WebStore, build: StoredBuild, rel: string): Response {
  const etag = `"${build.files[rel]}"`;
  const headers: Record<string, string> = { "cache-control": "no-cache", etag, "x-content-type-options": "nosniff" };
  void store.noteUsed(build.webHash);
  if (c.req.header("if-none-match") === etag) return new Response(null, { status: 304, headers });
  const stream = Readable.toWeb(createReadStream(store.filePath(build, rel))) as ReadableStream<Uint8Array>;
  return new Response(stream, { status: 200, headers: { ...headers, "content-type": MIME[extname(rel)] ?? "application/octet-stream" } });
}
