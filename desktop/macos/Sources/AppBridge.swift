import AppKit
import WebKit

/// 设置页「桌面应用」「关于与更新」两节（web/src/settings/DesktopAppSettings.tsx、AboutSettings.tsx）的入口：应用菜单「Navi」里那几项，
/// 页面经 `webkit.messageHandlers.naviApp.postMessage({ action })` 也能点。状态只在壳里有一份，变了就经
/// `__naviAppState(state)` 推给页面（菜单上点的也推）。只收自家页面主框架发的。
///
/// 桥只管收发：状态长什么样、每个动作做什么由 AppDelegate 起来时交进来（DesktopAppActions.swift），点的是
/// 菜单背后同一段代码。这样窗口这一层不必认识 Sparkle、远程开关这些零件（scripts/test-macos-client.mjs 只编窗口那几份）。
final class AppBridge: NSObject, WKScriptMessageHandler {
  static let messageName = "naviApp"
  /// 菜单上切了登录项、远程开关开始或结束切换：推一份新状态给开着的页面。
  static let changed = Notification.Name("NaviAppStateChanged")
  /// 形状对着 web/src/lib/desktopApp.ts 的 DesktopAppState。
  static var state: () -> [String: Any] = { [:] }
  static var perform: (_ action: String, _ window: NSWindow?) -> Void = { _, _ in }

  private weak var webView: WKWebView?

  init(webView: WKWebView) {
    self.webView = webView
    super.init()
    webView.configuration.userContentController.add(WeakMessageHandler(self), name: Self.messageName)
    NotificationCenter.default.addObserver(self, selector: #selector(push), name: Self.changed, object: nil)
    // 登录项这类状态在 app 外面也改得动（系统设置、launchctl）：回到 app 时现读一遍，同菜单每次打开都现读。
    NotificationCenter.default.addObserver(self, selector: #selector(push), name: NSApplication.didBecomeActiveNotification, object: nil)
    // 在跑的服务听不听外网变了（「重启服务后生效」随它变）。探活线程上发的，切回主线程再推。
    NotificationCenter.default.addObserver(forName: ServedInstance.changed, object: nil, queue: .main) { [weak self] _ in self?.push() }
  }

  /// 哪个线程都能调：推送落到主线程上做。
  static func notifyChanged() {
    DispatchQueue.main.async { NotificationCenter.default.post(name: changed, object: nil) }
  }

  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    guard message.frameInfo.isMainFrame, let page = message.frameInfo.request.url, NaviConfig.isSameOrigin(page),
          let current = webView?.url, NaviConfig.isSameOrigin(current),
          let body = message.body as? [String: Any], let action = body["action"] as? String else { return }
    if action != "state" { Self.perform(action, webView?.window) }
    push()
  }

  @objc private func push() {
    let state = Self.state()
    guard !state.isEmpty, let webView, let current = webView.url, NaviConfig.isSameOrigin(current),
          let data = try? JSONSerialization.data(withJSONObject: state),
          let json = String(data: data, encoding: .utf8) else { return }
    webView.evaluateJavaScript("window.__naviAppState && window.__naviAppState(\(json));", completionHandler: nil)
  }
}
