// 本机这份前端是哪一份（docs/hub.md 5.1）：读构建时算好的 `web/build-manifest.json`，
// 报给 `/api/health`、盖进交出去的 `index.html`、挂在每个 `/api` 响应头上。
//
// 每次用时现看一眼文件（按 stat 缓存解析结果），不在启动时读死：源码检出里 `npm -w web run build`
// 不重启服务就会换掉前端，开着的页面要靠这里的变化知道该刷新了。
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { MiddlewareHandler } from "hono";
import { NAVI_HEADERS } from "@navi/shared/http-headers";
import { WEB_BUILD_MANIFEST_FILE, WEB_HASH_META, isWebHash } from "@navi/shared/web-identity";
import { CODE_DIR } from "./data-root.js";

export type WebBuild = { version: string; webHash: string };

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
      const raw = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown; webHash?: unknown };
      parsed = typeof raw.version === "string" && raw.version && isWebHash(raw.webHash)
        ? { version: raw.version, webHash: raw.webHash }
        : null;
    } catch {
      parsed = null;
    }
    return parsed;
  };
}

/** 这台 navi 自己交出去的那份前端。 */
export const currentWebBuild = webBuildReader(join(CODE_DIR, "web"));

/** 交出 `index.html` 时盖上「这一份页面是哪份产物」。指纹只有十六进制，原样插进属性里是安全的。 */
export function stampWebHash(html: string, webHash: string | null | undefined): string {
  if (!isWebHash(webHash)) return html;
  return html.replace("</head>", `<meta name="${WEB_HASH_META}" content="${webHash}"></head>`);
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
