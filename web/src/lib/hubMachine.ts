// 这个页面看的是名下哪一台电脑（docs/hub.md 6.7）。
//
// 编号由 Hub 发页面时盖在 meta 里，页面活多久就认多久：换一台一律整页打开，不在页面里改口。没有 meta =
// 直接开在本机上（或者是 Hub 自己的登录、绑定页），下面几个函数都原样返回，行为跟没有 Hub 时一样。
//
// 编号在网址参数里，凡是自己拼的地址都要带上，漏一个在绑了多台时就是一次 409：
//   接口   → `apiPath()`（lib/apiClient.ts，已经带上）；手里是现成的 `/api/…` 整串时用 `apiUrl()`
//   页面   → `pageUrl()`；改当前地址用 `pushPage()` / `replacePage()`；换一台用 `openMachine()`
//   频道、锁、系统通知的名字 → `machineScoped()`；localStorage / sessionStorage 见 machineStorage.ts
// scripts/hub-machine-urls.mjs（前端 build 前置）拦着新写的裸地址。
import { HUB_MACHINE_META, readHubMachine, withHubMachine } from "@navi/shared/hub";

/** 文档上的编号；没有 = null。 */
export function pageHubMachine(doc: Document | undefined): string | null {
  return doc?.querySelector(`meta[name="${HUB_MACHINE_META}"]`)?.getAttribute("content")?.trim() || null;
}

export const hubMachine: string | null = pageHubMachine(typeof document === "undefined" ? undefined : document);

/** 现成的 `/api/…` 地址（服务端给的、正文里写的）。别的站点的地址原样返回。 */
export function apiUrl(url: string): string {
  return ownSiteUrl(url, hubMachine, globalThis.location?.origin);
}

/** 站内页面的地址。写成 `/…` 或完整网址都行；已经指明是哪一台的不改（比如从另一台复制来的链接）。 */
export const pageUrl = apiUrl;

/** `apiUrl` / `pageUrl` 的算法本体；页面属于哪一台、在哪个站上由参数给，测试直接调。 */
export function ownSiteUrl(url: string, machine: string | null, origin: string | undefined): string {
  if (!machine || !origin) return url;
  let target: URL;
  try {
    target = new URL(url, origin);
  } catch {
    return url;
  }
  if (target.origin !== origin || readHubMachine(target.search) !== null) return url;
  return withHubMachine(url, machine);
}

export function pushPage(url: string): void {
  window.history.pushState(null, "", pageUrl(url)); // allow-page-url
}

export function replacePage(url: string): void {
  window.history.replaceState(null, "", pageUrl(url)); // allow-page-url
}

/** 整页打开名下的某一台；null = 不指明，由 Hub 开上次看的那台，或者给出来挑。 */
export function openMachine(machine: string | null): void {
  window.location.assign(withHubMachine("/", machine)); // allow-page-url
}

/** 同一个浏览器里几个标签页共用的名字（频道、锁、系统通知的 tag）：两台电脑的标签页各说各的。 */
export function machineScoped(name: string): string {
  return hubMachine ? `${name}@${hubMachine}` : name;
}

/**
 * 地址栏补上编号。名下只有一台时不带也打得开，但之后再绑一台，手里这个网址就说不清是哪一台了 ——
 * 所以页面一启动就补，复制出去的、加进书签的从一开始就是完整的。
 */
export function stampPageAddress(): void {
  if (!hubMachine || typeof window === "undefined") return;
  const { pathname, search, hash } = window.location;
  if (readHubMachine(search) === null) replacePage(`${pathname}${search}${hash}`);
}
