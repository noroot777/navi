// 侧栏布局在前端的单点：窄栏（rail）还是单栏（single），见 docs/bots.md §7。
//
// 这一档存在服务端(AppSettings.sidebarLayout,个人面)，同配色一样**首屏等不起那一个来回**：
// 先按窄栏画出来、`/settings` 回来再换成单栏，就是每次打开整条侧栏跳一下。所以本机另存一份
// 镜像，首屏照它摆；`/settings` 一到按这个人自己的那份改正（settingsSync 推进来）。
//
// 这个文件不 import `api.ts`：它被 settingsSync 调，夹在中间才不会绕成环（同 theme.ts）。
import { useSyncExternalStore } from "react";
import type { SidebarLayout } from "@navi/shared";
import { SIDEBAR_LAYOUTS } from "@navi/shared";

const STORAGE_KEY = "navi.sidebarLayout";

const isSidebarLayout = (value: unknown): value is SidebarLayout =>
  typeof value === "string" && (SIDEBAR_LAYOUTS as readonly string[]).includes(value);

function readCached(): SidebarLayout {
  try {
    const cached = typeof window === "undefined" ? null : window.localStorage?.getItem(STORAGE_KEY);
    return isSidebarLayout(cached) ? cached : "rail";
  } catch {
    return "rail";
  }
}

let layout: SidebarLayout = readCached();
const listeners = new Set<() => void>();
const emit = () => { for (const notify of listeners) notify(); };

/** 学到一份新的偏好（读到设置、或用户刚选完还在保存途中 —— 选完立刻生效，不等往返）。 */
export function syncSidebarLayout(next: SidebarLayout): void {
  if (!isSidebarLayout(next)) return;
  try {
    window.localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // 存不进去只是下次开页可能先按旧的摆一下。
  }
  if (next === layout) return;
  layout = next;
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  // 另一个标签页里换了布局，这里跟着换（那边换档时会写这份镜像，storage 事件只发给别的标签页）。
  window.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEY || !isSidebarLayout(event.newValue) || event.newValue === layout) return;
    layout = event.newValue;
    emit();
  });
}

export function useSidebarLayout(): SidebarLayout {
  return useSyncExternalStore(subscribe, () => layout, () => layout);
}
