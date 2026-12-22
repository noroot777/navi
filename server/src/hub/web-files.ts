// 从产物仓库里发文件（docs/hub.md 5.2「发页面的规则」），以及 `/assets/*` 该从哪一份里取。
//
// 一个账号名下几台电脑的版本可以不同，浏览器要一个资源时得知道它属于哪台电脑的页面（6.7）。资源的地址写在
// 产物里，Hub 不改写产物，所以带不上编号；看的是是谁来要的（Referer，同源请求浏览器一定带着完整地址）：
//   · 页面来要：页面地址里有编号，就是那一台的那份。
//   · 另一个资源来要（懒加载的 chunk、样式里的字体）：来要的那个资源在谁那份里，就从谁那份里找。
//   · 都说不上来：名下每台的那份都算候选。
// 候选里这个路径只有一种内容才发，有歧义就 404，不挑一个 —— 挑错了页面会拿到另一个版本的代码。候选里一份都
// 没有，再按文件名在全部版本里找（assetOwner）：本机升级后，还开着的旧页面懒加载旧 chunk 不至于 404。
import { createReadStream } from "node:fs";
import { extname } from "node:path";
import { Readable } from "node:stream";
import type { Context } from "hono";
import { hubMachineId, readHubMachine } from "@navi/shared/hub";
import type { BindingRow } from "./bindings.js";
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

/** 这个文件该在哪几份里找。`own` 是 Hub 自带的那份。 */
function candidates(c: Context, store: WebStore, own: StoredBuild | null, machines: MachineWeb[], hubPage: string): StoredBuild[] {
  const buildsOf = (list: MachineWeb[]): StoredBuild[] => list.map((machine) => store.resolve(machine.webHash)).filter((build) => build !== null);
  const only = (machineId: string): StoredBuild[] => buildsOf(machines.filter((machine) => hubMachineId(machine.binding.fingerprint) === machineId));
  const direct = readHubMachine(new URL(c.req.url).search);
  if (direct !== null) return only(direct);
  const referer = refererOf(c);
  const from = referer && pathOf(referer);
  if (from === hubPage || from === `${hubPage}/`) return own ? [own] : [];
  const named = referer && readHubMachine(referer.search);
  if (named) return only(named);
  const all = machines.length ? buildsOf(machines) : own ? [own] : [];
  if (!from || !isAssetPath(from)) return all;
  const owners = [...all, ...(own ? [own] : [])].filter((build) => hasFile(build, from));
  return owners.length ? owners : all;
}

/** 要的是产物里的真文件就发它，仓库里没有（或说不清是哪一份）回 null。 */
export function storedFile(c: Context, store: WebStore, rel: string, own: StoredBuild | null, machines: MachineWeb[], hubPage: string): Response | null {
  if (!rel || rel === "index.html") return null;
  const found = candidates(c, store, own, machines, hubPage).filter((build) => hasFile(build, rel));
  const contents = new Set(found.map((build) => build.files[rel]));
  if (contents.size === 1) return sendFile(c, store, found[0]!, rel);
  if (contents.size > 1 || !isAssetPath(rel)) return null;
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
