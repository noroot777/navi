// 本机这份前端是哪一份（docs/hub.md 5.1）：读构建时算好的 `web/build-manifest.json`，
// 报给 `/api/health`、盖进交出去的 `index.html`、挂在每个 `/api` 响应头上。
//
// 每次用时现看一眼文件（按 stat 缓存解析结果），不在启动时读死：源码检出里 `npm -w web run build`
// 不重启服务就会换掉前端，开着的页面要靠这里的变化知道该刷新了。
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { MiddlewareHandler } from "hono";
import { NAVI_HEADERS } from "@navi/shared/http-headers";
import { sha256Hex } from "@navi/shared/web-build";
import { WEB_BUILD_MANIFEST_FILE, WEB_HASH_META, isWebHash } from "@navi/shared/web-identity";
import { clearEnv, readEnv } from "@navi/shared/env-names";
import { CODE_DIR } from "./data-root.js";

/** `indexSha`：这份构建里 index.html 的 sha256，交页面时拿它认「手里这份文档是不是这次构建的」。 */
export type WebBuild = { version: string; webHash: string; indexSha: string };

/** 读 `<webRoot>/build-manifest.json`。没有、读不出、形状不对一律 null —— 报不出身份就不报，不编一份。 */
export function webBuildReader(webRoot: string): () => WebBuild | null {
  const file = join(webRoot, WEB_BUILD_MANIFEST_FILE);
  let seen: string | null = null;
  let parsed: WebBuild | null = null;
  return () => {
    let stamp: string;
    try {
      const stat = statSync(file);
      stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    } catch {
      seen = null;
      return (parsed = null);
    }
    if (stamp === seen) return parsed;
    seen = stamp;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown; webHash?: unknown; files?: Record<string, unknown> };
      const indexSha = raw.files?.["index.html"];
      parsed = typeof raw.version === "string" && raw.version && isWebHash(raw.webHash) && isWebHash(indexSha)
        ? { version: raw.version, webHash: raw.webHash, indexSha }
        : null;
    } catch {
      parsed = null;
    }
    return parsed;
  };
}

/**
 * 这台 navi 交出去的前端所在的目录（`dist/` 和 `build-manifest.json` 在它底下），缺省是代码根下的 `web/`。
 * `NAVI_TEST_WEB_ROOT` 只给回归测试换一份夹具用（test:hub-local：本机把这份前端打包传到 Hub），读完从环境里拿掉。
 */
export const WEB_ROOT = readEnv(process.env, "NAVI_TEST_WEB_ROOT") || join(CODE_DIR, "web");
clearEnv(process.env, "NAVI_TEST_WEB_ROOT");

/** 这台 navi 自己交出去的那份前端。 */
export const currentWebBuild = webBuildReader(WEB_ROOT);

/**
 * 交出去的这份 index.html 是哪份产物。身份文件和 dist 不是一次写成的：构建开工先删身份、文件一个个
 * 改写、最后才写新身份；读文档和读身份之间也可能刚好换了一代。所以不拿「此刻磁盘上的身份」直接
 * 当文档的身份，要这份文档的字节和身份里记的 index.html 对上才认（入口分块一变 index.html 就变）。
 * 对不上、或者没有身份，答空串 —— 意思是「这份页面是谁不知道」，不是「不用比」（见 web-identity.ts）。
 */
export function pageWebHash(indexHtml: Uint8Array, build: WebBuild | null = currentWebBuild()): string {
  return build && sha256Hex(indexHtml) === build.indexSha ? build.webHash : "";
}

/** 盖上「这一份页面是哪份产物」。指纹只有十六进制或空串，原样插进属性里是安全的。 */
export function stampWebHash(html: string, webHash: string): string {
  const content = isWebHash(webHash) ? webHash : "";
  return html.replace("</head>", `<meta name="${WEB_HASH_META}" content="${content}"></head>`);
}

/**
 * 每个响应都带上本机此刻的指纹，页面拿它和自己文档上那份比（web/src/lib/webBuild.ts）。经 Hub 打开时
 * 这个头随本机的响应原样转过去，同一套比法照样成立。不分状态码，被闸拒掉的响应也带：它说的是
 * 「这台服务现在发的是哪份页面」，跟这次请求成没成无关。
 */
export function webHashHeader(read: () => WebBuild | null = currentWebBuild): MiddlewareHandler {
  return async (c, next) => {
    await next();
    const build = read();
    if (build) c.header(NAVI_HEADERS.webHash, build.webHash);
  };
}
