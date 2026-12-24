// 每份文档一开始就跑（src/window.rs 的 initialization_script），两件事：
//
//  · 窗口按钮画在左上角，内容铺到窗口顶（同 mac 的 WindowChrome.swift）：按钮由壳画进文档里，<html> 上给出
//    --window-titlebar-height（那一条多高）、--window-controls-width（占掉左边多宽），页面照这两个长度让位
//    （web/src/styles/window-shell.css）。页面没有 navi-window-chrome 那行 meta 就是不会让位：撤掉按钮、
//    报 titlebar，壳换回系统标题栏。
//  · 页面要告诉壳的事经 `page_report` 交回去。壳自己的那一屏（ui/index.html）只用得到窗口按钮这一半。
//
// 只归主框架：WebView2 把它塞进每一个 iframe（wry 的 for_main_frame_only 在 Windows 上不起作用），任务预览、文件预览里
// 那一页不是壳的页面，两件事都不该有（同 mac 的 forMainFrameOnly）。
(() => {
  if (window !== window.top || window.__naviShellReport) return;
  window.__naviShellReport = true;
  const local = location.hostname === "tauri.localhost";
  const post = (kind) => { try { window.__TAURI_INTERNALS__.invoke("page_report", { kind }); } catch {} };

  // ── 窗口按钮 ──────────────────────────────────────────────────────────
  const HEIGHT = 32;
  const BUTTON = 30;
  let titlebar = 0;
  const host = document.createElement("div");
  host.id = "navi-window-controls";
  // 标题栏空白处能拖窗口（下面的 grabs），按钮这一块不算空白。
  host.style.setProperty("--window-drag", "no-drag");
  host.attachShadow({ mode: "open" }).innerHTML = `
    <style>
      :host { position: fixed; z-index: 2147483647; top: 0; left: 0; display: flex; color: var(--window-controls-ink, var(--ink, CanvasText)); }
      button { display: grid; place-items: center; width: ${BUTTON}px; height: ${HEIGHT}px; margin: 0; padding: 0; border: 0; background: none; color: inherit; outline: none; cursor: default; }
      button:hover { background: color-mix(in srgb, currentColor 10%, transparent); }
      button:active { background: color-mix(in srgb, currentColor 16%, transparent); }
      button.close:hover { background: #c42b1c; color: #fff; }
      button.close:active { background: #b3271a; }
      svg { width: 10px; height: 10px; overflow: visible; fill: none; stroke: currentColor; }
      :host(:not([data-maximized])) .restore, :host([data-maximized]) .maximize { display: none; }
    </style>
    <button class="close" tabindex="-1" aria-label="关闭窗口"><svg viewBox="0 0 10 10"><path d="M.5.5l9 9m0-9l-9 9"/></svg></button>
    <button class="minimize" tabindex="-1" aria-label="最小化窗口"><svg viewBox="0 0 10 10"><path d="M0 5.5h10"/></svg></button>
    <button class="zoom" tabindex="-1" aria-label="最大化窗口"><svg viewBox="0 0 10 10"><path class="maximize" d="M.5.5h9v9h-9z"/><path class="restore" d="M.5 2.5h7v7h-7zM2.5 2.5v-2h7v7h-2"/></svg></button>`;
  const zoomButton = host.shadowRoot.querySelector(".zoom");
  for (const action of ["close", "minimize", "zoom"]) {
    host.shadowRoot.querySelector(`.${action}`).addEventListener("click", () => post(`window:${action}`));
  }
  // 按窗口按钮不该让正在编辑的输入框失焦。
  host.addEventListener("mousedown", (event) => event.preventDefault());
  // 最大化了没有只有壳知道：变了就推过来，新文档表态时也补一次。
  window.__naviWindowMaximized = (maximized) => {
    host.toggleAttribute("data-maximized", maximized);
    zoomButton.setAttribute("aria-label", maximized ? "还原窗口" : "最大化窗口");
  };
  const reserve = (height, width) => {
    const { style } = document.documentElement;
    titlebar = height;
    style.setProperty("--window-titlebar-height", `${height}px`);
    style.setProperty("--window-controls-width", `${width}px`);
  };
  // WebView2 在文档刚建出来时就跑这段，那一刻 <html> 还没有（documentElement 是 null）：等它一到就挂上。
  // data-window-shell 告诉页面它装在 Windows 的壳里（同 mac 壳写 "mac"）。
  // 小页面一口气解析完时，DOMContentLoaded 比下面的监听先到：declareChrome 自己先挂一次，之后不再挂第二回。
  let mounted = false;
  const mount = () => {
    const root = document.documentElement;
    if (mounted || !root) return mounted;
    mounted = true;
    root.dataset.windowShell = "windows";
    reserve(HEIGHT, BUTTON * 3);
    root.append(host);
    return true;
  };
  if (!mount()) new MutationObserver((_, observer) => { if (mount()) observer.disconnect(); }).observe(document, { childList: true });
  const declareChrome = () => {
    mount();
    if (local || document.querySelector("meta[name='navi-window-chrome'][content='overlay'], meta[name='ash-window-chrome'][content='overlay']")) return post("overlay");
    host.remove();
    reserve(0, 0);
    post("titlebar");
  };

  // ── 拖窗口 ────────────────────────────────────────────────────────────
  // 落点算不算标题栏的空白，判据同 mac 的 WindowChrome.swift（改一边看另一边）：在顶上那一条里，或页面用
  // --window-drag 划了进来；且不是能操作的东西。没用 WebView2 的 app-region：它按矩形圈，盖在标题栏上的菜单、
  // 弹层会被它当成标题栏拖走。
  const ROLES = [
    "button", "link", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "treeitem", "switch",
    "checkbox", "radio", "slider", "separator", "scrollbar", "textbox", "searchbox", "combobox", "spinbutton",
  ];
  const INTERACTIVE = [
    "a[href]", "button", "input", "textarea", "select", "summary", "label",
    "[tabindex]:not([tabindex='-1'])", "[contenteditable]:not([contenteditable='false'])", "[draggable='true']",
    ...ROLES.map((role) => `[role='${role}']`),
  ].join(",");
  const grabs = (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!titlebar || !target || event.button !== 0 || event.ctrlKey || target.closest(INTERACTIVE)) return false;
    const style = getComputedStyle(target);
    const region = style.getPropertyValue("--window-drag").trim();
    if (region === "no-drag" || (region !== "drag" && event.clientY >= titlebar)) return false;
    if (style.cursor !== "auto" && style.cursor !== "default") return false;
    // 落在滚动条上的不算。
    const box = target.getBoundingClientRect();
    return event.clientX <= box.left + target.clientLeft + target.clientWidth
      && event.clientY <= box.top + target.clientTop + target.clientHeight;
  };
  let origin = null;
  window.addEventListener("mousedown", (event) => {
    origin = null;
    if (!grabs(event)) return;
    // 不让这一下开始选字；点空白处让正在编辑的输入框失焦照旧（靠失焦提交的改名框指着它）。
    event.preventDefault();
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    origin = { x: event.screenX, y: event.screenY };
  }, true);
  window.addEventListener("mousemove", (event) => {
    if (!origin || Math.hypot(event.screenX - origin.x, event.screenY - origin.y) < 3) return;
    origin = null;
    // 手是不是还按着由壳那边认（松手那一下可能没送到页面），这里只管报。
    post("window:drag");
  }, true);
  window.addEventListener("mouseup", () => { origin = null; }, true);
  window.addEventListener("dblclick", (event) => { if (grabs(event)) post("window:zoom"); }, true);

  // ── 页面报回来的事 ────────────────────────────────────────────────────
  let reported = null;
  const report = () => {
    const size = document.documentElement?.dataset.windowSize;
    if (size && size !== reported) { reported = size; post("size:" + size); }
  };
  const declare = () => {
    declareChrome();
    if (!local) report();
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", declare, { once: true });
  else declare();
  if (local) return;

  // 系统通知的入口（web/src/lib/systemNotify.ts 认它；mac 壳那边是 webkit.messageHandlers.naviNotify）。
  window.__naviNotify = (notice) => { try { window.__TAURI_INTERNALS__.invoke("page_notify", { notice }); } catch {} };
  // 设置页「桌面应用」「关于与更新」两节（web/src/lib/desktopApp.ts）点的托盘菜单项，借 page_report 交给控制器；状态由控制器经
  // app_state 推回 __naviAppState。
  window.__naviApp = (action) => post("app:" + action);
  // 监听挂在 document 上、带 subtree，<html> 晚到也收得到；文档读完时再补报一次当前值，防它在监听生效之前就写好了。
  new MutationObserver(report).observe(document, { attributes: true, attributeFilter: ["data-window-size"], subtree: true });
  // 页面内换地址（切项目、切任务、进设置都走 History API，深链的 route 也是 pushState）不重载文档，壳的「开始载入」
  // 看不到：每换一次报一次当前地址，「在浏览器中打开」、服务重起后重载、断线后接回都要从用户此刻在看的那一页接着。
  let href = null;
  const where = () => { if (location.href !== href) { href = location.href; post("url:" + href); } };
  for (const name of ["pushState", "replaceState"]) {
    const original = History.prototype[name];
    History.prototype[name] = function (...args) { const result = original.apply(this, args); where(); return result; };
  }
  window.addEventListener("popstate", where);
  window.addEventListener("hashchange", where);
  window.addEventListener("error", (event) => {
    if (event.target instanceof HTMLScriptElement) post("broken:" + (event.target.src || "inline"));
  }, true);
})();
