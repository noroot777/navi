// 本机给的地址一律当不可信输入（docs/hub.md 3.2）：经 Hub 打开时，页面和 Hub 的登录态同源，本机（或者本机上被
// 提示词注入的 agent）给出的一条 `javascript:` 链接点下去就是在 Hub 的源上执行。纯函数，回归 test:hub-view。

const pageBase = (): string => (typeof window === "undefined" ? "http://localhost/" : window.location.href);

/** 只放行 http(s)：给 `window.open`、终端里的链接用。认不出、别的协议都是 null。 */
export function httpUrlOnly(raw: string, base: string = pageBase()): string | null {
  try {
    const url = new URL(raw, base);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * 正文里一张图的地址能不能交给 `<img>`：同源、`https:`、`data:image/…`、`blob:` 放行。`http:` 本机直连时照旧放
 * （保持原有行为）；经 Hub 时不放 —— Hub 页面的 CSP 本来就挡它（明文请求会把看的人的 IP 和所在网络露给对面），
 * 这里先认掉，画成一行「取不到」而不是一张裂图。
 */
export function imageSrcAllowed(raw: string, { viaHub, base = pageBase() }: { viaHub: boolean; base?: string }): boolean {
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    return false;
  }
  if (url.origin === new URL(base).origin && (url.protocol === "http:" || url.protocol === "https:")) return true;
  if (url.protocol === "https:" || url.protocol === "blob:") return true;
  if (url.protocol === "data:") return /^data:image\//i.test(url.href);
  return url.protocol === "http:" && !viaHub;
}
