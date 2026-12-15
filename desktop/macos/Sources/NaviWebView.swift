import AppKit
import WebKit

class NaviWebView: WKWebView {
  private var forwardingMouseGesture = false
  /// 交给 WebKit 按下、还没交给它松开的键（按位，同 `pressedMouseButtons`）。
  private var heldInWebKit = 0
  let compositionOnly = Bundle.main.object(forInfoDictionaryKey: "NaviMouseInputDuringCompositionOnly") as? Bool == true
  var composing = false
  private var consultInputMethod = true

  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

  override var inputContext: NSTextInputContext? {
    forwardingMouseGesture ? nil : super.inputContext
  }

  private func routeMouseGesture(_ event: NSEvent, forward: () -> Void) {
    // 兼容包：输入框仅有焦点时，不让同步输入法调用阻塞或吞掉点击。按下时决定整次手势的
    // 路径，避免按下引起焦点切换或结束组字后，拖动和松开被分给不同的接收方。
    if compositionOnly {
      switch event.type {
      case .leftMouseDown, .rightMouseDown, .otherMouseDown:
        consultInputMethod = composing
      default: break
      }
    }
    if consultInputMethod && inputContext?.handleEvent(event) == true { return }
    let wasForwarding = forwardingMouseGesture
    forwardingMouseGesture = true
    defer { forwardingMouseGesture = wasForwarding }
    let bit = Self.bit(of: event)
    switch event.type {
    case .leftMouseDown, .rightMouseDown, .otherMouseDown:
      releaseHeld(at: event)
      forward()
      heldInWebKit |= bit
    case .leftMouseUp, .rightMouseUp, .otherMouseUp:
      forward()
      heldInWebKit &= ~bit
    default:
      forward()
    }
  }

  /// 每一次按下都是一个新手势（同 MouseButtons）：之前交给 WebKit 按下、松开却没送到的键（远程断线、
  /// 被窗口拖动之类的跟踪循环吞掉），先替它补一次松开。WebKit 自己也记着「按着」，不补的话这次按下
  /// 只会变成 pointermove，拖动就起不来。WebKit 收到这次松开会照常补发那个手势的点击（落在当初按下处与
  /// 此处共同的外层元素上），相当于那次松开晚到了 —— 用户 2026-12-01 选的就是「第一下就能拖、接受这次迟到的点击」。
  private func releaseHeld(at event: NSEvent) {
    let held = heldInWebKit
    guard held != 0 else { return }
    heldInWebKit = 0
    MouseButtons.releasing {
      for number in 0..<Int.bitWidth where held & (1 << number) != 0 {
        let type: NSEvent.EventType = number == 0 ? .leftMouseUp : number == 1 ? .rightMouseUp : .otherMouseUp
        guard let up = NSEvent.mouseEvent(with: type, location: event.locationInWindow, modifierFlags: [],
          timestamp: event.timestamp, windowNumber: event.windowNumber, context: nil,
          eventNumber: event.eventNumber, clickCount: 1, pressure: 0) else { continue }
        switch type {
        case .leftMouseUp: super.mouseUp(with: up)
        case .rightMouseUp: super.rightMouseUp(with: up)
        default: super.otherMouseUp(with: up)
        }
      }
    }
  }

  private static func bit(of event: NSEvent) -> Int {
    switch event.type {
    case .leftMouseDown, .leftMouseUp: return 1
    case .rightMouseDown, .rightMouseUp: return 2
    default: return 1 << min(max(event.buttonNumber, 2), Int.bitWidth - 2)
    }
  }

  override func mouseDown(with event: NSEvent) {
    routeMouseGesture(event) { super.mouseDown(with: event) }
  }

  override func mouseUp(with event: NSEvent) {
    routeMouseGesture(event) { super.mouseUp(with: event) }
  }

  override func mouseDragged(with event: NSEvent) {
    routeMouseGesture(event) { super.mouseDragged(with: event) }
  }

  override func rightMouseDown(with event: NSEvent) {
    routeMouseGesture(event) { super.rightMouseDown(with: event) }
  }

  override func rightMouseUp(with event: NSEvent) {
    routeMouseGesture(event) { super.rightMouseUp(with: event) }
  }

  override func rightMouseDragged(with event: NSEvent) {
    routeMouseGesture(event) { super.rightMouseDragged(with: event) }
  }

  override func otherMouseDown(with event: NSEvent) {
    routeMouseGesture(event) { super.otherMouseDown(with: event) }
  }

  override func otherMouseUp(with event: NSEvent) {
    routeMouseGesture(event) { super.otherMouseUp(with: event) }
  }

  override func otherMouseDragged(with event: NSEvent) {
    routeMouseGesture(event) { super.otherMouseDragged(with: event) }
  }
}
