import AppKit
import Sparkle
import WebKit

/// 设置页「桌面应用」那一节（web/src/settings/DesktopAppSettings.tsx）的入口：应用菜单「Navi」里那几项，
/// 页面经 `webkit.messageHandlers.naviApp.postMessage({ action })` 也能点。点的是菜单背后同一段代码，
/// 确认框照旧是原生的；状态只在这里有一份，变了就经 `__naviAppState(state)` 推给页面（菜单上点的也推）。
/// 只收自家页面主框架发的。
final class AppBridge: NSObject, WKScriptMessageHandler {
  static let messageName = "naviApp"
  /// 菜单上切了登录项、远程开关开始或结束切换：推一份新状态给开着的页面。
  static let changed = Notification.Name("NaviAppStateChanged")

  private weak var webView: WKWebView?
  private weak var controller: BrowserWindowController?

  init(webView: WKWebView, controller: BrowserWindowController) {
    self.webView = webView
    self.controller = controller
    super.init()
    webView.configuration.userContentController.add(WeakMessageHandler(self), name: Self.messageName)
    NotificationCenter.default.addObserver(self, selector: #selector(push), name: Self.changed, object: nil)
  }

  static func notifyChanged() {
    NotificationCenter.default.post(name: changed, object: nil)
  }

  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    guard message.frameInfo.isMainFrame, let page = message.frameInfo.request.url, NaviConfig.isSameOrigin(page),
          let current = webView?.url, NaviConfig.isSameOrigin(current),
          let body = message.body as? [String: Any], let action = body["action"] as? String else { return }
    let window = self.controller?.window
    switch action {
    case "toggleLogin":
      do { try LoginService.setEnabled(!LoginService.isEnabled) } catch { NSAlert(error: error).runModal() }
    case "toggleRemote":
      if NaviConfig.isLocal { RemoteAccessSwitch.toggle(self.controller) }
    case "checkUpdates":
      (AppUpdater.shared.menuTarget as? SPUStandardUpdaterController)?.checkForUpdates(nil)
    case "checkMcp":
      if NaviConfig.isLocal { HostMcpSetup.check(window: window) }
    case "revealLogs":
      RuntimeLog.reveal()
    default:
      break
    }
    push()
  }

  @objc private func push() {
    guard let webView, let current = webView.url, NaviConfig.isSameOrigin(current),
          let data = try? JSONSerialization.data(withJSONObject: Self.state()),
          let json = String(data: data, encoding: .utf8) else { return }
    webView.evaluateJavaScript("window.__naviAppState && window.__naviAppState(\(json));", completionHandler: nil)
  }

  /// 形状对着 web/src/lib/desktopApp.ts 的 DesktopAppState。
  private static func state() -> [String: Any] {
    let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? NaviConfig.bundleVersion
    return [
      "platform": "mac",
      "version": version,
      "local": NaviConfig.isLocal,
      "updates": AppUpdater.shared.menuTarget != nil,
      "login": ["checked": LoginService.isEnabled, "enabled": true],
      "remote": [
        "checked": NaviConfig.allowsOtherDevices,
        "enabled": NaviConfig.isLocal && !RemoteAccessSwitch.busy,
        "pending": ServedInstance.networkPending,
      ],
      "mcp": NaviConfig.isLocal,
    ]
  }
}
