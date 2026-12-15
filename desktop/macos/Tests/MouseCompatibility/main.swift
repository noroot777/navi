import AppKit
import WebKit

// 模拟一个连空输入框上的鼠标事件也会吃掉的输入法。使用同一份 WebKit，比较普通包和兼容包。
private final class ConsumingContext: NSTextInputContext {
  var seen: [NSEvent.EventType] = []
  override func handleEvent(_ event: NSEvent) -> Bool {
    seen.append(event.type)
    return true
  }
}

private final class ProbeView: NaviWebView {
  lazy var consuming = ConsumingContext(client: self as! NSTextInputClient)
  override var inputContext: NSTextInputContext? { super.inputContext == nil ? nil : consuming }
}

private final class ProbeWindow: NSWindow {
  override var isKeyWindow: Bool { true }
  override var isMainWindow: Bool { true }
  override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
}

func waitFor(_ label: String, _ condition: () -> Bool) {
  let end = Date().addingTimeInterval(6)
  while !condition() {
    if Date() > end { fputs("FAIL: \(label)\n", stderr); exit(1) }
    RunLoop.current.run(until: Date().addingTimeInterval(0.01))
  }
}

private final class ProbeApplication: NSApplication {
  override var isActive: Bool { true }
}

let app = ProbeApplication.shared
app.setActivationPolicy(.accessory)
app.finishLaunching()
MouseButtons.install()
MouseButtons.system = { MouseButtons.observed }
private let window = ProbeWindow(contentRect: NSRect(x: 0, y: 0, width: 500, height: 320),
  styleMask: [.titled], backing: .buffered, defer: false)
window.setFrameOrigin(NSPoint(x: -26000, y: -21000))
let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
private let view = ProbeView(frame: window.contentLayoutRect, configuration: config)
window.contentView = view
let chrome = WindowChrome(window: window, webView: view)
chrome.refresh()
window.orderFrontRegardless()
window.makeKey()
window.makeFirstResponder(view)
view.loadHTMLString("""
  <meta name="navi-window-chrome" content="overlay">
  <body style="padding:60px"><input id="name"><button id="cancel">取消</button>
  <script>window.events = []; window.composition = [];
    for (let key of ['compositionstart','compositionupdate','compositionend'])
      document.addEventListener(key, () => composition.push(key))
    for (let key of ['mousedown','mouseup','click'])
    document.getElementById('cancel').addEventListener(key, () => events.push(key));</script>
  """, baseURL: nil)

func js(_ code: String) -> String {
  var result: String?
  view.evaluateJavaScript(code) { value, error in result = String(describing: value ?? error ?? "nil") }
  waitFor("JavaScript 响应") { result != nil }
  return result!
}

let client = view as! NSTextInputClient
func focus() {
  _ = js("document.getElementById('name').focus(); events=[]")
  waitFor("输入框获得焦点") { view.inputContext === view.consuming }
  view.consuming.seen.removeAll()
}
func clickCancel() {
  let point = js("""
    (()=>{const b=document.querySelector('#cancel'),r=b.getBoundingClientRect();
    const x=r.x+r.width/2,y=r.y+r.height/2;
    return document.elementFromPoint(x,y)===b ? [x,y].join(',') : ''})()
    """).split(separator: ",").compactMap { Double($0) }
  precondition(point.count == 2, "取消按钮没有命中")
  let local = NSPoint(x: point[0], y: view.isFlipped ? point[1] : view.bounds.height - point[1])
  for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
    app.sendEvent(NSEvent.mouseEvent(with: type, location: view.convert(local, to: nil), modifierFlags: [],
      timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
      eventNumber: -16001, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0)!)
  }
}

waitFor("加载页面") { js("!!document.getElementById('cancel')") == "1" }
focus()
precondition(!client.hasMarkedText())
clickCancel()
let compatibility = CommandLine.arguments.contains("--compat")
if compatibility {
  precondition(view.consuming.seen.isEmpty, "空输入框点击进入了输入法")
  waitFor("页面按序收到完整点击") { js("events.join(',')") == "mousedown,mouseup,click" }
} else {
  precondition(view.consuming.seen == [.leftMouseDown, .leftMouseUp])
  precondition(js("events.join(',')").isEmpty)
}
focus()
let replacement = NSRange(location: NSNotFound, length: 0)
client.setMarkedText(NSAttributedString(string: "ni"), selectedRange: NSRange(location: 2, length: 0), replacementRange: replacement)
waitFor("页面收到组字") { js("document.getElementById('name').value") == "ni" }
waitFor("开始组字") { js("composition.at(-1)") == "compositionupdate" }
if compatibility { waitFor("组字通知抵达") { view.composing } }
clickCancel()
precondition(view.consuming.seen == [.leftMouseDown, .leftMouseUp], "组字中的点击仍归输入法")
precondition(js("events.join(',')").isEmpty)
client.insertText("你", replacementRange: replacement)
waitFor("中文上屏") { js("document.getElementById('name').value") == "你" }
if compatibility {
  waitFor("结束组字") { js("composition.at(-1)") == "compositionend" && !view.composing }
  view.consuming.seen.removeAll()
  clickCancel()
  waitFor("上屏后首击") { js("events.join(',')") == "mousedown,mouseup,click" }
  precondition(view.consuming.seen.isEmpty)
}
window.orderOut(nil)
print("Mouse input OK, compatibility=\(compatibility)")
