import AppKit
import WebKit

private final class ButtonsProbeWindow: NSWindow {
  override var isKeyWindow: Bool { true }
  override var isMainWindow: Bool { true }
  override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
}

/// 系统的按键状态卡住时（中键、侧键一直报「按着」，即 4|8），页面照样收到成对的 pointerdown / pointerup。
/// 不经 MouseButtons 时 WebKit 把卡住的键算进 buttons：松手不发 pointerup，之后的按下只变成 pointermove。
/// 过滤由 runWindowChromeProbe 在建第一个 WKWebView 之前装上（同正式启动），这里只换系统那份按键状态。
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
    <script>window.seen=[];window.clicks=0;for(const type of ['pointerdown','pointermove','pointerup'])
    document.addEventListener(type,event=>{const entry=type+':'+event.buttons;if(seen.at(-1)!==entry)seen.push(entry)});
    for(const type of ['click','auxclick'])document.addEventListener(type,()=>clicks++);</script>
    """, baseURL: nil)
  let deadline = Date().addingTimeInterval(5)
  while js("document.readyState") != "complete" && Date() < deadline { spin(0.01) }

  func event(_ type: NSEvent.EventType, y: CGFloat, number: Int) -> NSEvent {
    NSEvent.mouseEvent(with: type, location: NSPoint(x: 100, y: y), modifierFlags: [],
      timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
      eventNumber: number, clickCount: 1, pressure: type == .leftMouseUp ? 0 : 1)!
  }

  // 一次完整拖动：页面收到成对的 pointerdown / pointerup、一次点击。`released`：这次按下之前 WebKit
  // 还记着别的键按着，先收到替它补的那次松开（pointerup:0），连同那个手势迟到的一次点击。
  func drag(_ round: Int, released: Bool = false) {
    _ = js("seen=[];clicks=0")
    leftHeld = true
    app.sendEvent(event(.leftMouseDown, y: 150, number: 100 + round))
    require(NSEvent.pressedMouseButtons == 1, "round \(round): only the button of this gesture counts: \(NSEvent.pressedMouseButtons)")
    for step in 1...3 { app.sendEvent(event(.leftMouseDragged, y: 150 - CGFloat(step * 10), number: 100 + round)) }
    leftHeld = false
    app.sendEvent(event(.leftMouseUp, y: 120, number: 100 + round))
    require(NSEvent.pressedMouseButtons == 0, "round \(round): release clears the button")
    let expected = (released ? "pointerup:0," : "") + "pointerdown:1,pointermove:1,pointerup:0"
    let deadline = Date().addingTimeInterval(5)
    while js("seen.join(',')") != expected && Date() < deadline { spin(0.01) }
    require(js("seen.join(',')") == expected, "round \(round): stuck system buttons stay out of pointer events: \(js("seen.join(',')"))")
    require(js("clicks") == (released ? "2" : "1"), "round \(round): the drag's own click plus the late one: \(js("clicks"))")
  }
  // NSEvent.mouseEvent 造不出中键（buttonNumber 恒为 0），借 CGEvent 指定按键。
  func middle(_ type: CGEventType) -> NSEvent {
    NSEvent(cgEvent: CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: .zero, mouseButton: .center)!)!
  }

  // 卡住的键 app 从没见过按下。
  drag(0)
  drag(1)

  // app 收到过中键按下，松开丢了，系统那边也跟着卡住；光标停着直接按下拖：这次按下就是新手势，旧记录作废。
  app.sendEvent(middle(.otherMouseDown))
  require(MouseButtons.observed == 4, "middle press is recorded: \(MouseButtons.observed)")
  drag(2)

  // 中键按下还进了 WebKit，松开没到：它自己也记着「按着」。下一次按下前替它补上松开，这次拖动照样完整。
  app.sendEvent(middle(.otherMouseDown))
  webView.otherMouseDown(with: event(.otherMouseDown, y: 150, number: 300))
  drag(3, released: true)
  drag(4)

  // 左键的松开被别的跟踪循环吞了（比如拖窗口）：同样先补，再开始这次拖动。
  leftHeld = true
  webView.mouseDown(with: event(.leftMouseDown, y: 150, number: 310))
  leftHeld = false
  drag(5, released: true)

  // 指针空移时一个键都没按着，悬停时页面看到的 buttons 也是 0。
  app.sendEvent(middle(.otherMouseDown))
  app.sendEvent(event(.mouseMoved, y: 160, number: 0))
  require(MouseButtons.observed == 0, "a move with no button held voids the stale record")

  // 按下后松开被别的跟踪循环吞了：系统那边已经松开，这边的旧记录不再作数，下一次按下作废它。
  leftHeld = true
  MouseButtons.note(event(.leftMouseDown, y: 150, number: 200))
  leftHeld = false
  require(NSEvent.pressedMouseButtons == 0, "a missed release does not outlive the system state")
  MouseButtons.note(middle(.otherMouseDown))
  require(MouseButtons.observed == 4, "the next press drops the stale record: \(MouseButtons.observed)")
  MouseButtons.note(middle(.otherMouseUp))
  require(MouseButtons.observed == 0, "middle release clears its own bit")
}
