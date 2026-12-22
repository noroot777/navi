import { apiUrl, hubMachine } from "./hubMachine.ts";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "0.0.0.0", "[::]"]);

/**
 * 预览地址在这个页面里该怎么写；null = 从这里打不开。
 *
 * 走代理的是 `/api/tasks/…/preview/open/…`，跟着页面的 origin 走，经 Hub 时由 Hub 跳到预览域名上。直连的是
 * 那台电脑上的一个端口：局域网里打开的把主机名换成页面的主机名就通，经 Hub 时页面的主机名是 Hub，换了也不通。
 */
export function browserPreviewUrl(value: string, pageUrl = globalThis.location?.href, viaHub = hubMachine !== null): string | null {
  if (!pageUrl) return value;
  try {
    const page = new URL(pageUrl);
    const url = new URL(value, page.origin);
    if (LOOPBACK.has(url.hostname) && url.origin !== page.origin) {
      if (viaHub) return null;
      if (!LOOPBACK.has(page.hostname)) url.hostname = page.hostname;
    }
    return apiUrl(url.href);
  } catch { return value; }
}

export function previewNoticeText(text: string, pageUrl = globalThis.location?.href, viaHub = hubMachine !== null): string {
  const gateway = /(^|[\s：:(])(\/api\/tasks\/[A-Za-z0-9_-]{1,80}\/preview\/open\/[A-Za-z0-9_-]{1,64})/g;
  const direct = /(^|[\s：:(（])(https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\])(?::\d+)?(?=$|[\s/?#`"'<>()（）。，；！？,;!?])(?:[/?#][^\s`"'<>()（）。，；！？]*)?)/gi;
  const resolve = (_all: string, before: string, address: string) => before + (browserPreviewUrl(address, pageUrl, viaHub) ?? address);
  return text.replace(gateway, resolve).replace(direct, resolve);
}
