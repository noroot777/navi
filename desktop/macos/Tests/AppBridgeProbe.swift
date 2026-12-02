import AppKit
import WebKit

/// 设置页「桌面应用」那一节和壳之间的来回（AppBridge）：页面经 naviApp 点的动作交到 AppDelegate 装进来的那份
/// perform，状态经 __naviAppState 推回页面；菜单上点的（notifyChanged）也推。别的来源的页面点不动。
/// 跑在真 WKWebView 里，页面是内联的、不连任何服务；perform 是假的，不碰登录项和远程开关。
func runAppBridgeProbe() -> Never {
  DispatchQueue.global().asyncAfter(deadline: .now() + 60) {
    fputs("FAIL: app bridge probe timed out\n", stderr)
    exit(1)
  }
  NSApplication.shared.setActivationPolicy(.accessory)
  var performed: [String] = []
  var login = false
  AppBridge.perform = { action, _ in
    performed.append(action)
    if action == "toggleLogin" { login.toggle() }
  }
  AppBridge.state = { ["platform": "mac", "login": ["checked": login, "enabled": true]] }

  func spin(_ seconds: TimeInterval) { RunLoop.main.run(until: Date().addingTimeInterval(seconds)) }
  func js(_ webView: WKWebView, _ source: String) -> String {
    var result: String?
    webView.evaluateJavaScript(source) { value, error in
      result = error.map { "ERROR: \($0)" } ?? String(describing: value ?? "nil")
    }
    let deadline = Date().addingTimeInterval(10)
    while result == nil && Date() < deadline { spin(0.01) }
    return result ?? "TIMEOUT"
  }
  func eventually(_ message: String, _ condition: () -> Bool) {
    let deadline = Date().addingTimeInterval(5)
    while !condition() && Date() < deadline { spin(0.02) }
    require(condition(), message)
  }
  let page = "<script>window.got = []; window.__naviAppState = (state) => window.got.push(state);</script>"
  func open(_ base: URL) -> (WKWebView, AppBridge) {
    let webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 200, height: 100))
    let bridge = AppBridge(webView: webView)
    webView.loadHTMLString(page, baseURL: base)
    eventually("page at \(base) loads") { js(webView, "document.readyState") == "complete" }
    return (webView, bridge)
  }
  let pushed = { (webView: WKWebView) in js(webView, "JSON.stringify(window.got.map((s) => s.login.checked))") }

  let (ours, bridge) = open(NaviConfig.windowURL)
  _ = js(ours, "webkit.messageHandlers.naviApp.postMessage({ action: 'state' }), 1")
  eventually("asking for state pushes it back") { pushed(ours) == "[false]" }
  require(performed.isEmpty, "asking for state performs nothing (\(performed))")
  _ = js(ours, "webkit.messageHandlers.naviApp.postMessage({ action: 'toggleLogin' }), 1")
  eventually("an action reaches perform and the new state comes back") { performed == ["toggleLogin"] && pushed(ours) == "[false,true]" }
  login = false
  AppBridge.notifyChanged()
  eventually("a menu change is pushed to the open page") { pushed(ours) == "[false,true,false]" }

  let (foreign, other) = open(URL(string: "http://evil.example:9/")!)
  _ = js(foreign, "webkit.messageHandlers.naviApp.postMessage({ action: 'toggleLogin' }), 1")
  spin(0.5)
  require(performed == ["toggleLogin"], "a page from another origin cannot perform (\(performed))")
  require(pushed(foreign) == "[]", "a page from another origin gets no state (\(pushed(foreign)))")
  withExtendedLifetime((bridge, other)) {}
  print("APPBRIDGE OK")
  exit(0)
}
