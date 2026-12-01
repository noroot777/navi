import AppKit
import WebKit

private final class ButtonsProbeWindow: NSWindow {
  override var isKeyWindow: Bool { true }
  override var isMainWindow: Bool { true }
  override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
}

/// 系统的按键状态卡住时（中键、侧键一直报「按着」，即 4|8），页面照样收到成对的 pointerdown / pointerup。
/// 不经 MouseButtons 时 WebKit 把卡住的键算进 buttons：松手不发 pointerup，之后的按下只变成 pointermove。
func runMouseButtonsProbe(_ app: NSApplication, spin: (TimeInterval) -> Void) {
  let window = ButtonsProbeWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 200),
    styleMask: [.titled, .closable], backing: .buffered, defer: false)
  window.setFrameOrigin(NSPoint(x: -24000, y: -20000))
  defer { window.orderOut(nil) }
  let webView = NaviWebView(frame: window.contentLayoutRect)
  window.contentView = webView
  window.orderFrontRegardless()
  window.makeKey()
  window.makeFirstResponder(webView)

  MouseButtons.install()
  let realSystem = MouseButtons.system
  defer { MouseButtons.system = realSystem }
  var leftHeld = false
  MouseButtons.system = { 4 | 8 | (leftHeld ? 1 : 0) }

  func js(_ source: String) -> String {
    var result: String?
    webView.evaluateJavaScript(source) { value, error in
      result = error.map { "ERROR: \($0)" } ?? String(describing: value ?? "nil")
    }
    let deadline = Date().addingTimeInterval(5)
    while result == nil && Date() < deadline { spin(0.01) }
    return result ?? "TIMEOUT"
  }
  webView.loadHTMLString("""
    <style>body{margin:0}#row{position:absolute;inset:0}</style><div id="row"></div>
    <script>window.seen=[];for(const type of ['pointerdown','pointermove','pointerup'])
    document.addEventListener(type,event=>{const entry=type+':'+event.buttons;if(seen.at(-1)!==entry)seen.push(entry)});</script>
    """, baseURL: nil)
  let deadline = Date().addingTimeInterval(5)
  while js("document.readyState") != "complete" && Date() < deadline { spin(0.01) }

  func event(_ type: NSEvent.EventType, y: CGFloat, number: Int) -> NSEvent {
    NSEvent.mouseEvent(with: type, location: NSPoint(x: 100, y: y), modifierFlags: [],
      timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
      eventNumber: number, clickCount: 1, pressure: type == .leftMouseUp ? 0 : 1)!
  }

  for round in 0..<2 {
    _ = js("seen=[]")
    leftHeld = true
    app.sendEvent(event(.leftMouseDown, y: 150, number: 100 + round))
    require(NSEvent.pressedMouseButtons == 1, "only the button this app saw go down counts: \(NSEvent.pressedMouseButtons)")
    for step in 1...3 { app.sendEvent(event(.leftMouseDragged, y: 150 - CGFloat(step * 10), number: 100 + round)) }
    leftHeld = false
    app.sendEvent(event(.leftMouseUp, y: 120, number: 100 + round))
    require(NSEvent.pressedMouseButtons == 0, "release clears the button")
    let expected = "pointerdown:1,pointermove:1,pointerup:0"
    let deadline = Date().addingTimeInterval(5)
    while js("seen.join(',')") != expected && Date() < deadline { spin(0.01) }
    require(js("seen.join(',')") == expected, "round \(round): stuck system buttons stay out of pointer events: \(js("seen.join(',')"))")
  }

  // 按下后松开被别的跟踪循环吞了：系统那边已经松开，这边的旧记录不再作数，下一次按下顺手清掉它。
  leftHeld = true
  MouseButtons.note(event(.leftMouseDown, y: 150, number: 200))
  leftHeld = false
  require(NSEvent.pressedMouseButtons == 0, "a missed release does not outlive the system state")
  // NSEvent.mouseEvent 造不出中键（buttonNumber 恒为 0），借 CGEvent 指定按键。
  func middle(_ type: CGEventType) -> NSEvent {
    NSEvent(cgEvent: CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: .zero, mouseButton: .center)!)!
  }
  MouseButtons.note(middle(.otherMouseDown))
  require(MouseButtons.observed == 4, "the next press drops the stale record: \(MouseButtons.observed)")
  MouseButtons.note(middle(.otherMouseUp))
  require(MouseButtons.observed == 0, "middle release clears its own bit")
}
