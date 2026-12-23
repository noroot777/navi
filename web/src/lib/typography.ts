// 字号与字体在前端的单点：用户选的字号、界面字体、代码字体 → 页面根上的几个 CSS 变量。
// 全站字号都是「出厂大小 × --font-scale」，字体都从 --font-sans / --font-mono 取（styles/global.css），
// 这里只负责拨变量，不碰任何一条规则。
//
// 存在服务端（AppSettings 的 fontSize / uiFont / codeFont，个人面）。同配色一样本机另存一份镜像，
// 首屏照它画，免得每次打开都先按出厂字号排一遍、`/settings` 回来再整页跳一下。镜像不用搬进
// index.html：bundle 起来之前页面上一个字都没有。
//
// 这个文件不 import `api.ts`：它被 settingsSync 调，夹在中间才不会绕成环（同 theme.ts）。
import { useSyncExternalStore } from "react";
import type { AppSettings } from "@navi/shared";
import { DEFAULT_APP_SETTINGS, isFontName, isFontSize } from "@navi/shared";

export type Typography = Pick<AppSettings, "fontSize" | "uiFont" | "codeFont">;

const STORAGE_KEY = "navi.typography";

/** 认得的照收；缺的、不认识的那几项用 `fallback` 的。 */
function normalize(value: Partial<Typography> | null | undefined, fallback: Typography = DEFAULT_APP_SETTINGS): Typography {
  return {
    fontSize: isFontSize(value?.fontSize) ? value.fontSize : fallback.fontSize,
    uiFont: isFontName(value?.uiFont) ? value.uiFont : fallback.uiFont,
    codeFont: isFontName(value?.codeFont) ? value.codeFont : fallback.codeFont,
  };
}

function parse(raw: string | null): Typography {
  try {
    return normalize(JSON.parse(raw ?? "null") as Partial<Typography> | null);
  } catch {
    return normalize(null);
  }
}

function readCached(): Typography {
  try {
    return parse(typeof window === "undefined" ? null : window.localStorage?.getItem(STORAGE_KEY) ?? null);
  } catch {
    // 隐私模式下读 localStorage 会抛：当作没存过。
    return normalize(null);
  }
}

// 同 theme.ts：服务端渲染的测试会把这里一起 import 进去，那边没有页面可拨。
const inBrowser = typeof window !== "undefined" && typeof document !== "undefined"
  && typeof window.addEventListener === "function";

let current = readCached();
const listeners = new Set<() => void>();

const same = (a: Typography, b: Typography) =>
  a.fontSize === b.fontSize && a.uiFont === b.uiFont && a.codeFont === b.codeFont;

/** 字体名 → font-family 里的一项。名字里不会有引号和反斜杠（isFontName），直接套引号就行。 */
const quoted = (name: string) => `"${name}"`;

/** 没选的那一项把变量摘掉，露出 global.css 里的出厂值。 */
function setVar(name: string, value: string | null): void {
  const { style } = document.documentElement;
  if (value === null) style.removeProperty(name);
  else style.setProperty(name, value);
}

/** 现在的字号是出厂的几倍，同 CSS 里的 --font-scale。给用像素数算高度的地方用。 */
export const fontScaleOf = ({ fontSize }: Typography): number => fontSize / DEFAULT_APP_SETTINGS.fontSize;

function paint(): void {
  const { uiFont, codeFont } = current;
  const scale = fontScaleOf(current);
  setVar("--font-scale", scale === 1 ? null : String(scale));
  setVar("--ui-font", uiFont ? quoted(uiFont) : null);
  setVar("--code-font", codeFont ? quoted(codeFont) : null);
  setVar("--font-features", uiFont ? "normal" : null);
}

function change(next: Typography): void {
  current = next;
  if (inBrowser) paint();
  for (const notify of listeners) notify();
}

export const typography = (): Typography => current;

/** 学到一份新的偏好（读到设置、或用户刚选完还在保存途中 —— 选完立刻生效，不等往返）。 */
export function syncTypography(settings: Typography): void {
  const next = normalize(settings, current);
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 存不进去只是下次开页可能先按旧的排一下。
  }
  if (same(next, current)) return;
  change(next);
}

/** 字号或字体变了。给自己量过字宽、行高的地方重新量用。返回退订函数。 */
export function onTypographyChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTypography(): Typography {
  return useSyncExternalStore(onTypographyChange, typography, typography);
}

/** 自己画字、读不了 CSS 变量的地方（终端）用：选的代码字体排在它自己那一串前面。 */
export const withCodeFont = (fallback: string): string =>
  current.codeFont ? `${quoted(current.codeFont)}, ${fallback}` : fallback;

if (inBrowser) {
  // 另一个标签页里改了，这里跟着改（storage 事件只发给别的标签页）。
  window.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEY) return;
    const next = parse(event.newValue);
    if (same(next, current)) return;
    change(next);
  });
  paint();
}
