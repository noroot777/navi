// 这个页面是不是还停在旧版前端上（docs/hub.md 5.1）。
//
// 页面自己的那份指纹是交出文档的一方盖在 meta 里的（本机 serveSpa，或 Hub）；本机此刻的那份挂在每个
// 接口响应头上。两份对不上 = 本机升级了、或者重新构建了前端，而这个页面还开着 —— 提示刷新。
// 文档上没有 meta（vite 开发服务器、还没有构建身份的老产物）就不比：开发时有热更新，不该一直喊刷新。
import { NAVI_HEADERS } from "@navi/shared/http-headers";
import { WEB_HASH_META } from "@navi/shared/web-identity";
import { observeResponses } from "./apiClient.ts";

const pageHash = typeof document === "undefined"
  ? null
  : document.querySelector(`meta[name="${WEB_HASH_META}"]`)?.getAttribute("content")?.trim() || null;

let servedHash: string | null = null;
const listeners = new Set<() => void>();

/** 读一个响应上本机报的指纹。没带这个头的响应（Hub 自己的接口、出错的代理）不改变判断。 */
export function noteServedWebHash(response: Response): void {
  const served = response.headers.get(NAVI_HEADERS.webHash)?.trim();
  if (!pageHash || !served || served === servedHash) return;
  servedHash = served;
  for (const listener of listeners) listener();
}

export function webBuildOutdated(): boolean {
  return pageHash !== null && servedHash !== null && servedHash !== pageHash;
}

export function subscribeWebBuild(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 不等下一个接口请求，主动问一次（断线重连之后：本机多半刚换过版本）。 */
export function probeWebBuild(): void {
  if (!pageHash) return;
  void fetch("/api/health", { cache: "no-store" }).then(noteServedWebHash, () => {});
}

observeResponses(noteServedWebHash);
