import AppKit
import WebKit

private final class SwipeProbeWindow: NSWindow {
  override var isKeyWindow: Bool { true }
  override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
}

/// 从 CGEvent 换算来的窗口内位置在屏幕外的窗口上不对，按给定的报。
private final class PlacedEvent: NSEvent {
  static var location = NSPoint.zero
  override var locationInWindow: NSPoint { Self.location }
}

/// loadHTMLString 的页面不进前进 / 后退列表，得是一次正经的载入。
private final class SwipeProbePage: NSObject, WKURLSchemeHandler {
  let html: String
  init(_ html: String) { self.html = html }
  func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
    task.didReceive(URLResponse(url: task.request.url!, mimeType: "text/html", expectedContentLength: -1, textEncodingName: "utf-8"))
    task.didReceive(Data(html.utf8))
    task.didFinish()
  }
  func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}

/// 双指横扫后退 / 前进：真的滚动事件走 NaviWebView.scrollWheel，页面照样收得到，换页看页面自己的历史。
func runHistorySwipeProbe(spin: (TimeInterval) -> Void) {
  HistorySwipe.isEnabled = { true }
  let window = SwipeProbeWindow(contentRect: NSRect(x: 0, y: 0, width: 640, height: 320),
    styleMask: [.titled, .closable], backing: .buffered, defer: false)
  window.setFrameOrigin(NSPoint(x: -28000, y: -20000))
  defer { window.orderOut(nil) }
  let container = NSView(frame: NSRect(x: 0, y: 0, width: 640, height: 320))
  let config = WKWebViewConfiguration()
  config.setURLSchemeHandler(SwipeProbePage("""
    <style>html,body{margin:0;height:100%;overflow:hidden}div,iframe{position:absolute;left:0;width:640px;height:40px;border:0}
    .strip{overflow-x:auto}.strip>p{width:2000px;margin:0;height:20px}
    #contained{overscroll-behavior-x:contain}#menu{overflow-y:auto;overscroll-behavior:contain}</style>
    <div id="strip" class="strip" style="top:100px"><p>wide</p></div>
    <div id="contained" class="strip" style="top:150px"><p>wide</p></div>
    <div id="canvas" style="top:200px">canvas</div>
    <iframe id="frame" sandbox="allow-scripts" style="top:240px" srcdoc="<style>body{margin:0}</style>
      <div style='width:300px;height:40px;overflow-x:auto;float:left'><p style='width:900px;margin:0;height:20px'>wide</p></div>plain"></iframe>
    <div id="menu" style="top:280px"><p style="height:200px">tall</p></div>
    <script>canvas.addEventListener('wheel',event=>event.preventDefault(),{passive:false})</script>
    """), forURLScheme: "swipe-probe")
  let webView = NaviWebView(frame: container.bounds, configuration: config)
  webView.configuration.userContentController.addUserScript(HistorySwipe.frameScript)
  let swipe = HistorySwipe(webView: webView)
  webView.interceptScroll = { swipe.handle($0) }
  container.addSubview(webView)
  container.addSubview(swipe.indicator)
  window.contentView = container
  window.orderFrontRegardless()
  window.makeKey()
  window.makeFirstResponder(webView)

  func js(_ source: String) -> String {
    var result: String?
    webView.evaluateJavaScript(source) { value, error in
      result = error.map { "ERROR: \($0)" } ?? String(describing: value ?? "nil")
    }
    let deadline = Date().addingTimeInterval(5)
    while result == nil && Date() < deadline { spin(0.01) }
    return result ?? "TIMEOUT"
  }
  func eventually(_ message: String, _ condition: () -> Bool) {
    let deadline = Date().addingTimeInterval(5)
    while !condition() && Date() < deadline { spin(0.01) }
    require(condition(), message)
  }
  enum Phase: Int64 { case none = 0, began = 1, changed = 2, ended = 4, cancelled = 8 }
  /// (x, fromTop) 是指针在页面里的位置。
  func scroll(_ dx: Int32, _ dy: Int32 = 0, _ phase: Phase, momentum: Int64 = 0, at point: (CGFloat, CGFloat)) {
    let event = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0)!
    event.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
    event.setIntegerValueField(.scrollWheelEventScrollPhase, value: phase.rawValue)
    event.setIntegerValueField(.scrollWheelEventMomentumPhase, value: momentum)
    event.timestamp = CGEventTimestamp(ProcessInfo.processInfo.systemUptime * 1e9)
    // 事件认哪扇窗：NSEvent.windowNumber 读的就是它。
    event.setIntegerValueField(CGEventField(rawValue: 51)!, value: Int64(window.windowNumber))
    let wheel = NSEvent(cgEvent: event)!
    object_setClass(wheel, PlacedEvent.self)
    PlacedEvent.location = NSPoint(x: point.0, y: 320 - point.1)
    webView.scrollWheel(with: wheel)
  }
  /// 一次完整的横扫：每 16ms 一步。hold = 抬手前先停一下（不带速度）。
  func drag(_ step: Int32, dy: Int32 = 0, steps: Int, at point: (CGFloat, CGFloat) = (320, 60), hold: Bool = true, end: Phase = .ended,
            beforeRelease: () -> Void = {}) {
    scroll(step, dy, .began, at: point)
    for _ in 1..<max(steps, 2) { spin(0.016); scroll(step, dy, .changed, at: point) }
    if hold { spin(0.2) }
    beforeRelease()
    scroll(0, 0, end, at: point)
  }
  func page() -> String { js("location.hash") }
  func settled(_ expected: String, _ message: String) { eventually("\(message) (at \(page()))") { page() == expected } }
  func stays(_ expected: String, _ message: String) {
    spin(0.35)
    require(page() == expected, "\(message) (at \(page()))")
    require(!swipe.indicator.isShown, "\(message): no arrow left behind")
  }

  webView.load(URLRequest(url: URL(string: "swipe-probe://page/")!))
  eventually("swipe page loaded") { js("document.readyState") == "complete" && js("location.host") == "page" }
  _ = js("for(const name of ['a','b','c'])history.pushState(null,'','#'+name)")
  eventually("three pages of history") { page() == "#c" && webView.canGoBack }
  require(!webView.allowsBackForwardNavigationGestures, "WebKit's own page-sliding gesture stays off")
  spin(0.3)

  // 页面一动不动，只有箭头跟着手走；够远变实心，松手才走。
  var seen: (shown: Bool, armed: Bool, x: CGFloat) = (false, false, 0)
  drag(12, steps: 5, end: .ended) { seen = (swipe.indicator.isShown, swipe.indicator.armed, swipe.indicator.frame.minX) }
  require(seen.shown && !seen.armed, "a short pull shows an outlined arrow (\(seen))")
  stays("#c", "letting go early stays on this page")
  drag(12, steps: 10) {
    seen = (swipe.indicator.isShown, swipe.indicator.armed, swipe.indicator.frame.minX)
    require(webView.frame == container.bounds && page() == "#c", "the page neither moves nor navigates while the fingers are down")
  }
  require(seen.shown && seen.armed && seen.x == 14, "a full pull arms the arrow at the left edge (\(seen))")
  settled("#b", "releasing a full pull goes back")
  scroll(-30, 0, .none, momentum: 1, at: (320, 110))
  spin(0.1)
  require(js("strip.scrollLeft") == "0", "momentum after the swipe does not scroll the page it landed on")
  drag(-12, steps: 10) { seen = (swipe.indicator.isShown, swipe.indicator.armed, swipe.indicator.frame.maxX) }
  require(seen.armed && seen.x == 626, "going forward pulls the arrow from the right edge (\(seen))")
  settled("#c", "the opposite swipe goes forward")
  drag(-12, steps: 10)
  stays("#c", "nothing ahead, nothing happens")

  drag(12, steps: 10, end: .cancelled)
  stays("#c", "a cancelled gesture does not navigate")
  drag(12, dy: 12, steps: 12)
  stays("#c", "a diagonal scroll is not a swipe")
  drag(20, steps: 3, hold: false)
  settled("#b", "a quick flick goes back without the full distance")
  drag(-12, steps: 10)
  settled("#c", "back to the last page")

  // 页面自己要用掉这次横向滚动的地方，一律让给它。
  _ = js("strip.scrollLeft=600;contained.scrollLeft=0")
  drag(12, steps: 10, at: (320, 110))
  stays("#c", "a strip that can still scroll keeps the gesture")
  eventually("and really scrolls") { (Double(js("strip.scrollLeft")) ?? 600) < 600 }
  _ = js("strip.scrollLeft=0")
  spin(0.2)
  drag(12, steps: 10, at: (320, 110))
  settled("#b", "a strip already at its start lets the swipe through")
  drag(-12, steps: 10)
  settled("#c", "back to the last page")
  drag(12, steps: 10, at: (320, 160))
  stays("#c", "overscroll-behavior: contain keeps the gesture even at the edge")
  drag(12, steps: 10, at: (320, 210))
  stays("#c", "a page that handles the wheel itself keeps the gesture")
  drag(12, steps: 10, at: (320, 295))
  settled("#b", "a vertical list with overscroll containment does not block the swipe")
  drag(-12, steps: 10)
  settled("#c", "back to the last page")

  // 跨源的内嵌页面：外层看不进去，由它自己答。
  func enter(_ x: CGFloat, _ fromTop: CGFloat) {
    // 屏幕外的窗口收不到空移的指针；点一下同样会让页面知道指针进来了。
    let events: [(NSEvent.EventType, (NSEvent) -> Void)] = [(.leftMouseDown, webView.mouseDown), (.leftMouseUp, webView.mouseUp)]
    for (type, send) in events {
      send(NSEvent.mouseEvent(with: type, location: NSPoint(x: x, y: 320 - fromTop), modifierFlags: [],
        timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
        eventNumber: 9100, clickCount: 1, pressure: type == .leftMouseUp ? 0 : 1)!)
    }
    spin(0.3)
  }
  enter(100, 250)
  drag(-12, steps: 3, at: (100, 250))
  spin(0.2)
  drag(12, steps: 10, at: (100, 250))
  stays("#c", "a scrollable strip inside an embedded page keeps the gesture")
  enter(500, 250)
  drag(12, steps: 10, at: (500, 250))
  settled("#b", "an embedded page with nothing to scroll lets the swipe through")

  HistorySwipe.isEnabled = { false }
  drag(12, steps: 10)
  stays("#b", "the system setting turns the gesture off")
  HistorySwipe.isEnabled = { true }

  if let path = ProcessInfo.processInfo.environment["NAVI_SWIPE_SHOT"] { shoot(swipe.indicator, to: path) }
  print("PASS: history swipe")
}

/// 看样子用：浅色 / 深色 × 没划够 / 划够了，四颗并排存成一张图。
private func shoot(_ indicator: HistorySwipeIndicator, to path: String) {
  let sheet = NSImage(size: NSSize(width: 240, height: 60), flipped: false) { _ in
    for (index, look) in [(false, false), (false, true), (true, false), (true, true)].enumerated() {
      let (dark, armed) = look
      (dark ? NSColor(white: 0.08, alpha: 1) : NSColor(white: 0.94, alpha: 1)).setFill()
      NSRect(x: index * 60, y: 0, width: 60, height: 60).fill()
      indicator.track(armed ? .forward : .back, progress: armed ? 1 : 0.7, dark: dark)
      let shot = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 108, pixelsHigh: 108, bitsPerSample: 8, samplesPerPixel: 4,
        hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
      shot.size = indicator.bounds.size
      let context = NSGraphicsContext(bitmapImageRep: shot)!
      indicator.displayIfNeeded()
      indicator.layer!.render(in: context.cgContext)
      shot.draw(in: NSRect(x: index * 60 + 12, y: 12, width: 36, height: 36), from: .zero, operation: .sourceOver, fraction: 1,
        respectFlipped: false, hints: nil)
    }
    return true
  }
  let rep = NSBitmapImageRep(data: sheet.tiffRepresentation!)!
  try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: path))
}
