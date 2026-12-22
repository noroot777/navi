// 这个页面是不是还停在旧版前端上（docs/hub.md 5.1）。
//
// 页面自己的那份指纹是交出文档的一方盖在 meta 里的（本机 serveSpa，或 Hub）；本机此刻的那份挂在每个
// 接口响应头上。两份对不上 = 本机升级了、或者重新构建了前端，而这个页面还开着 —— 提示刷新。
// meta 的三种形状见 shared/src/web-identity.ts 的 WEB_HASH_META：空串是「交出时认不出是哪份」（构建到
// 一半时打开的页面），之后接口报出任何指纹都算换过版；没有 meta（vite 开发服务器）就不比。
import { NAVI_HEADERS } from "@navi/shared/http-headers";
import { WEB_HASH_META } from "@navi/shared/web-identity";
import { apiPath, observeResponses } from "./apiClient.ts";

/** 文档上的身份：null = 不比；"" = 不知道是哪份；其余是指纹。 */
export function pageWebIdentity(doc: Document | undefined): string | null {
  const content = doc?.querySelector(`meta[name="${WEB_HASH_META}"]`)?.getAttribute("content");
  return content === null || content === undefined ? null : content.trim();
}

/** 本机报出 `served` 之后，身份为 `page` 的页面算不算旧了。 */
export function outdatedBy(page: string | null, served: string | null | undefined): boolean {
  return page !== null && !!served && served !== page;
}

/**
 * 一个页面的换版观察：`note` 每个响应看一眼。一旦发现换过版就一直算旧，直到重新加载 —— 页面手里的
 * 代码不会因为后到的响应变回新的；不锁住的话，升级前发出、升级后才到的那个响应会把已经出现的提示又收回去。
 */
export function webBuildWatcher(page: string | null) {
  let outdated = false;
  const listeners = new Set<() => void>();
  return {
    page,
    /** 读一个响应上本机报的指纹。没带这个头的响应（Hub 自己的接口、出错的代理）不改变判断。 */
    note(response: Pick<Response, "headers">): void {
      if (outdated || !outdatedBy(page, response.headers.get(NAVI_HEADERS.webHash)?.trim())) return;
      outdated = true;
      for (const listener of listeners) listener();
    },
    outdated: (): boolean => outdated,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const watcher = webBuildWatcher(pageWebIdentity(typeof document === "undefined" ? undefined : document));

export const webBuildOutdated = watcher.outdated;
export const subscribeWebBuild = watcher.subscribe;

/** 不等下一个接口请求，主动问一次（断线重连之后：本机多半刚换过版本）。 */
export function probeWebBuild(): void {
  if (watcher.page === null || watcher.outdated()) return;
  void fetch(apiPath("/health"), { cache: "no-store" }).then(watcher.note, () => {});
}

observeResponses(watcher.note);
