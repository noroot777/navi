// 桌面壳（mac app、Windows app）自己的那几个开关：设置页「桌面应用」一节和应用菜单 / 托盘菜单是同一份，
// 两边点的都是壳里同一段代码，状态也只在壳里有一份。
//
// 页面 → 壳：
//   · mac：`webkit.messageHandlers.naviApp.postMessage({ action })`（desktop/macos/Sources/AppBridge.swift）
//   · Windows：`__naviApp(action)`，壳在每份文档开头注入（desktop/windows/shell/src/window.rs PAGE_SCRIPT），
//     经 page_report 交给控制器（desktop/windows/launcher/controller.mjs 的 appAction）
// 壳 → 页面：两边都调 `__naviAppState(state)`。页面开口要（action "state"），菜单上点了、远程开关切到一半也推。
// 动作本身没有回执：切「允许其他设备访问」要弹原生确认框、还要重启服务，结果只能等壳推回来的状态说。

export interface DesktopAppState {
  platform: "mac" | "windows";
  version: string;
  /** 窗口连的是这台电脑上自己那份服务（连别处的 navi 时远程开关和 MCP 登记都无从谈起）。 */
  local: boolean;
  /** 这份构建带不带更新源（开发构建不带）。 */
  updates: boolean;
  login: { checked: boolean; enabled: boolean };
  /** pending：在跑的服务没按这个勾起，点它就是按勾重启。 */
  remote: { checked: boolean; enabled: boolean; pending: boolean };
  /** 能不能检查本机 CLI 的 Navi MCP 登记（只有 mac 壳有这一项）。 */
  mcp: boolean;
}

export type DesktopAppAction = "state" | "toggleLogin" | "toggleRemote" | "checkUpdates" | "checkMcp" | "revealLogs";

type ShellWindow = Window & {
  webkit?: { messageHandlers?: { naviApp?: { postMessage: (message: { action: DesktopAppAction }) => void } } };
  __naviApp?: (action: DesktopAppAction) => void;
  __naviAppState?: (state: DesktopAppState) => void;
};

let latest: DesktopAppState | null = null;
const listeners = new Set<(state: DesktopAppState) => void>();

(window as ShellWindow).__naviAppState = (state) => {
  latest = state;
  for (const listener of listeners) listener(state);
};

function bridge(): ((action: DesktopAppAction) => void) | null {
  const shell = window as ShellWindow;
  const mac = shell.webkit?.messageHandlers?.naviApp;
  if (mac) return (action) => mac.postMessage({ action });
  return typeof shell.__naviApp === "function" ? shell.__naviApp : null;
}

/** 页面是不是装在桌面壳里（浏览器里打开的没有这一节）。 */
export function inDesktopApp(): boolean {
  return bridge() !== null;
}

export function sendDesktopApp(action: DesktopAppAction): void {
  bridge()?.(action);
}

/** 订上壳推来的状态，顺手要一份当前的。返回退订。 */
export function watchDesktopApp(listener: (state: DesktopAppState) => void): () => void {
  listeners.add(listener);
  if (latest) listener(latest);
  sendDesktopApp("state");
  return () => { listeners.delete(listener); };
}
