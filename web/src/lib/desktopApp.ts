// 桌面壳（mac app、Windows app）自己的那几项：设置页「桌面应用」「关于与更新」两节和应用菜单 / 托盘菜单是同一份，
// 两边点的都是壳里同一段代码，状态也只在壳里有一份。
//
// 页面 → 壳：
//   · mac：`webkit.messageHandlers.naviApp.postMessage({ action })`（desktop/macos/Sources/AppBridge.swift）
//   · Windows：`__naviApp(action)`，壳在每份文档开头注入（desktop/windows/shell/src/window.rs page.js），
//     经 page_report 交给控制器（desktop/windows/launcher/controller.mjs 的 appActions）
// 壳 → 页面：两边都调 `__naviAppState(state)`。页面开口要（action "state"），菜单上点了、远程开关切到一半也推。
// 动作本身没有回执：切「允许其他设备访问」要弹原生确认框、还要重启服务，结果只能等壳推回来的状态说。

export interface DesktopAppState {
  platform: "mac" | "windows";
  version: string;
  /** 窗口连的是这台电脑上自己那份服务（连别处的 navi 时远程开关和 MCP 登记都无从谈起）。 */
  local: boolean;
  /** 这份构建带不带更新源（开发构建不带）。 */
  updates: boolean;
  /** 正在查有没有新版。只有 Windows 壳报：mac 上 Sparkle 自己弹「正在检查」的窗口。 */
  checking?: boolean;
  /** 更新还差最后一步（新版服务等着换上、下好的更新等着装）时是那颗按钮上的字，没有是 null。菜单上同名那一项就是它。 */
  pendingUpdate?: string | null;
  /** 数据放在哪、服务在哪个地址。上面这三样比壳老的版本不报。 */
  dataDir?: string | null;
  service?: string;
  login: { checked: boolean; enabled: boolean };
  /** pending：在跑的服务没按这个勾起，点它就是按勾重启。 */
  remote: { checked: boolean; enabled: boolean; pending: boolean };
  /** 能不能检查本机 CLI 的 Navi MCP 登记（只有 mac 壳有这一项）。 */
  mcp: boolean;
}

export type DesktopAppAction = "state" | "toggleLogin" | "toggleRemote" | "checkUpdates" | "resumeUpdate" | "checkMcp" | "revealLogs";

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

/** 装在哪个壳里：看入口是谁注入的，不用等壳回话。 */
export function desktopPlatform(): DesktopAppState["platform"] | null {
  const shell = window as ShellWindow;
  if (shell.webkit?.messageHandlers?.naviApp) return "mac";
  return typeof shell.__naviApp === "function" ? "windows" : null;
}

export function sendDesktopApp(action: DesktopAppAction): void {
  bridge()?.(action);
}

const ASK_EVERY_MS = 1_500;
const ASK_TIMES = 4;

/**
 * 订上壳推来的状态，顺手要一份当前的。返回退订。
 * 要了没回音（壳那边推送没落进页面、控制器正忙）就隔一阵再要，几次都没有就 onSilent：页面上要说出来、给个重试，
 * 不能只剩一个标题让人干等。缓存里的旧值先画上（fresh=false），但照样再要一份新的；壳这一回答过话才是 fresh。
 * 会改状态的控件要等 fresh：壳收的是「翻一下」而不是目标值，照着旧值点，翻过去的方向可能和画面上相反。
 */
export function watchDesktopApp(listener: (state: DesktopAppState, fresh: boolean) => void, onSilent: () => void): () => void {
  let answered = false;
  let asked = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const receive = (state: DesktopAppState) => {
    answered = true;
    clearTimeout(timer);
    listener(state, true);
  };
  const ask = () => {
    if (answered) return;
    if (asked === ASK_TIMES) return onSilent();
    asked += 1;
    sendDesktopApp("state");
    timer = setTimeout(ask, ASK_EVERY_MS);
  };
  listeners.add(receive);
  if (latest) listener(latest, false);
  ask();
  return () => {
    clearTimeout(timer);
    listeners.delete(receive);
  };
}
