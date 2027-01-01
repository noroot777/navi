// 系统通知的客户端那一半。任务、Bot 说完了这两类什么时候弹、弹什么字由服务端定（server/src/system-notify.ts、
// server/src/bot/notify.ts，SSE 上的 task.notify），这里只管弹出来、点了回到那个任务（Bot 的写的是它那条对话，地址落地时换成它的
// 对话页，workspace/WorkspaceShell.tsx）。
// 另一类是新设备申请连进这台 Navi，何时弹、弹什么在 lib/pairNotify.ts，弹出来同样走这里（showSystemNotice）。
//
// 弹到哪儿：
//   · mac app、Windows app：交给壳（desktop/macos/Sources/SystemNotifications.swift、desktop/windows/shell/src/notify.rs）。
//     mac 的 WKWebView 里没有网页通知；Windows 的 WebView2 有，但弹出来署名是 WebView2、点了回不到任务。默认开着。
//   · 浏览器：网页通知（Notification），要这台设备上自己打开过、浏览器也给了权限。只在 https 或本机地址下有。
// 开关记在这台设备上（权限本来就是按设备给的），设置页「通知」那一块改它。
//
// 正对着看的那个任务不弹：这台设备上哪个页面在前台挂着它的会话视图（lib/taskViewing.ts，几个页面互相报），弹了只是
// 噪音。几个页面各收到一份时靠 key 合成一条（浏览器和 Windows 按 tag、mac 按通知 id 替换）。
import type { ServerEvent } from "@navi/shared";
import { subscribeEvents } from "./events.ts";
import { machineScoped, pushPage } from "./hubMachine.ts";
import { safeStorage } from "./safeStorage.ts";
import { batchNotices, WINDOW_MS, type Shown } from "./noticeBatch.ts";
import { startTaskViewing, viewedSomewhere } from "./taskViewing.ts";

type Notice = Extract<ServerEvent, { type: "task.notify" }>;
interface NativeMessage { title: string; subtitle: string; body: string; key: string; project: string | null; task: string | null }
type NativeWindow = Window & {
  /** mac 壳的入口（WKScriptMessageHandler）。 */
  webkit?: { messageHandlers?: { naviNotify?: { postMessage: (message: NativeMessage) => void } } };
  /** Windows 壳的入口（壳在每份文档开头注入，desktop/windows/shell/src/window.rs PAGE_SCRIPT）。 */
  __naviNotify?: (message: NativeMessage) => void;
};

const PREF_KEY = "navi:system-notify";
const listeners = new Set<() => void>();

function nativeBridge(): ((message: NativeMessage) => void) | null {
  const shell = window as NativeWindow;
  const mac = shell.webkit?.messageHandlers?.naviNotify;
  if (mac) return (message) => mac.postMessage(message);
  return typeof shell.__naviNotify === "function" ? shell.__naviNotify : null;
}

export type NotifyChannel = "native" | "browser" | "none";

/** 这里能弹到哪儿。浏览器在非安全来源（http 的局域网地址）下没有 Notification。 */
export function notifyChannel(): NotifyChannel {
  if (nativeBridge()) return "native";
  return typeof Notification !== "undefined" && window.isSecureContext ? "browser" : "none";
}

/** 浏览器拒过权限：只能去浏览器的网站设置里改，页面再请求也不会弹框。 */
export function notifyBlocked(): boolean {
  return notifyChannel() === "browser" && Notification.permission === "denied";
}

export function systemNotifyEnabled(): boolean {
  const channel = notifyChannel();
  if (channel === "none") return false;
  const stored = safeStorage.get(PREF_KEY);
  if (channel === "native") return stored !== "off";
  return stored === "on" && Notification.permission === "granted";
}

/** 打开 / 关上。浏览器里打开要先拿到权限，拿不到就还是关着（返回实际结果）。 */
export async function setSystemNotifyEnabled(next: boolean): Promise<boolean> {
  if (next && notifyChannel() === "browser" && Notification.permission !== "granted") {
    await Notification.requestPermission().catch(() => "denied");
  }
  safeStorage.set(PREF_KEY, next ? "on" : "off");
  for (const listener of listeners) listener();
  return systemNotifyEnabled();
}

/** 开关变了（本页改的，或者同一设备上别的页面改的）。 */
export function onSystemNotifyChange(listener: () => void): () => void {
  const fromOtherPage = (event: StorageEvent) => { if (event.key === PREF_KEY) listener(); };
  listeners.add(listener);
  window.addEventListener("storage", fromOtherPage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", fromOtherPage);
  };
}

/** 点了通知：回到那个任务（同 navi:// 链接落地那样推一条历史、发一次 popstate，不重载）。 */
export function openNoticeTarget(projectId: string | null, taskId: string | null): void {
  window.focus();
  if (!projectId) return;
  const params = new URLSearchParams({ project: projectId, ...(taskId ? { task: taskId } : {}) });
  pushPage(`/?${params.toString()}`);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

function show(notice: Shown): void {
  const bridge = nativeBridge();
  if (bridge) {
    bridge({
      title: notice.title, subtitle: notice.subtitle, body: notice.body, key: notice.key,
      project: notice.projectId, task: notice.taskId,
    });
    return;
  }
  const body = notice.subtitle ? `${notice.body}\n${notice.subtitle}` : notice.body;
  const shown = new Notification(notice.title, { body, tag: machineScoped(notice.key) });
  shown.onclick = () => {
    openNoticeTarget(notice.projectId, notice.taskId);
    shown.close();
  };
}

/** 弹一条（开关开着才弹）。回交没交给系统：系统那边不收（权限中途被收回、原生桥这一下不在）是 false，调用方可以下次再试。 */
export function showSystemNotice(notice: Shown): boolean {
  if (!systemNotifyEnabled()) return false;
  try {
    show(notice);
    return true;
  } catch {
    return false;
  }
}

/** 整个页面听一份（App 里挂一次）。前后脚到的几条攒一下，多了合成一条（lib/noticeBatch.ts）。返回退订。 */
export function startSystemNotify(): () => void {
  startTaskViewing();
  let pending: Notice[] = [];
  let timer: number | null = null;
  const flush = () => {
    timer = null;
    const batch = pending.filter((notice) => !viewedSomewhere(notice.taskId));
    pending = [];
    if (!systemNotifyEnabled()) return;
    for (const notice of batchNotices(batch)) {
      try {
        show(notice);
      } catch {
        // 系统那边不收（权限中途被收回、原生桥这一下不在）：这一条就不弹了，侧栏照样标着。
      }
    }
  };
  const unsubscribe = subscribeEvents((event) => {
    if (event.type !== "task.notify" || !systemNotifyEnabled() || viewedSomewhere(event.taskId)) return;
    pending.push(event);
    timer ??= window.setTimeout(flush, WINDOW_MS);
  });
  return () => {
    unsubscribe();
    if (timer !== null) window.clearTimeout(timer);
  };
}
