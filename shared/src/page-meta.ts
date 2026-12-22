// 从一份页面文档里读出某个 `<meta name=… content=…>` 的值。
//
// 两处要「从别人交出的页面文档里抬一个 meta 下来」：vite 开发服务器向后端借真人动作凭据
// （web/vite/page-token.ts），Hub 经隧道向本机借同一份凭据、顺带读本机那份页面的指纹（server/src/hub/
// web-pages.ts，docs/hub.md 3.4）。只认 meta 的名字、原样取 content，**不对内容的格式再写一份正则** ——
// 凭据长什么样由发它、收它的那一处说了算，这里自己猜一份迟早和那边对不上。
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function readPageMeta(html: string, name: string): string | null {
  const tag = new RegExp(`<meta\\b[^>]*\\bname=["']${escapeRegExp(name)}["'][^>]*>`, "i").exec(html)?.[0];
  if (!tag) return null;
  const content = /\bcontent=["']([^"']*)["']/i.exec(tag)?.[1];
  return content === undefined ? null : content.trim();
}

/** 文档里有没有这个 meta（内容是空串也算有）。 */
export const carriesPageMeta = (html: string, name: string): boolean => readPageMeta(html, name) !== null;
