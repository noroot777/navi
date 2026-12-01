import AppKit
import ObjectiveC

/// WebKit 给页面的 `buttons`（哪几个键正按着）不看这次事件本身，而是问 `+[NSEvent pressedMouseButtons]`
/// —— 整台机器的 HID 状态。那份状态会卡住：2026-12-01 用户这台机器上中键、侧键一直报「按着」，
/// 其实没人按。WebKit 的 pointer 事件按它判断指针按没按着：松手时 buttons 仍不为 0，就不发 pointerup，
/// 认定指针一直按着，之后每一次按下都只发 pointermove。页面里所有靠 pointer 事件的交互
/// （拖动排序、拖分隔条、点外面关浮层）在 app 里全部失灵，点击（click）却照常，看上去就是「拖不动」。
///
/// 所以这里只让系统状态里**这次手势按下、还没松开**的键作数：卡住的键这边从没见过按下，滤掉；
/// 本 app 漏收了某次松开（按下后被别的跟踪循环吞了、远程断线），也不拖累之后的手势：
///  · 每一次按下都是一个新手势，之前记着的键一律作废。「上一个键的松开丢了」和「按着它又按下另一个键」
///    在事件流里一模一样，分不出来；Navi 的界面不用组合按键，所以按前者处理。WebKit 那一侧由 NaviWebView
///    在同一时刻替它补上松开。
///  · 指针空移（`mouseMoved`，AppKit 只在一个键都没按着时发它）时同样作废，悬停时的 buttons 也就是 0。
/// 系统报「没按着」的键这里也不会凭空加上，所以除了去掉幻影键，WebKit 和 AppKit 看到的与原来一致。
enum MouseButtons {
  /// 本 app 收到过按下、还没收到松开的键，按位（左键 1、右键 2、中键 4……，同 `pressedMouseButtons`）。
  private(set) static var observed = 0
  /// 正在替 WebKit 补松开（NaviWebView）：这期间一个键都不算按着，补的那次松开才是真正的 pointerup。
  private static var releasingHeld = false
  /// 系统那份按键状态。探针里没有真鼠标，换成它自己的回答。
  static var system: () -> Int = { 0 }
  private static var monitor: Any?

  /// 在第一个 WKWebView 建出来之前调一次；重复调用无副作用。
  static func install() {
    guard monitor == nil,
          let method = class_getClassMethod(NSEvent.self, #selector(getter: NSEvent.pressedMouseButtons)) else { return }
    typealias Getter = @convention(c) (AnyClass, Selector) -> Int
    let original = unsafeBitCast(method_getImplementation(method), to: Getter.self)
    let selector = method_getName(method)
    system = { original(NSEvent.self, selector) }
    let replacement: @convention(block) (AnyClass) -> Int = { _ in releasingHeld ? 0 : system() & observed }
    method_setImplementation(method, imp_implementationWithBlock(replacement))

    // 本地监视器在事件派发之前跑：WebKit 拿这次事件造页面事件时，按位已经更新好了。
    monitor = NSEvent.addLocalMonitorForEvents(matching: [
      .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp, .otherMouseDown, .otherMouseUp, .mouseMoved,
    ]) { event in
      note(event)
      return event
    }
  }

  static func note(_ event: NSEvent) {
    if event.type == .mouseMoved { return observed = 0 }
    guard (0..<Int.bitWidth).contains(event.buttonNumber) else { return }
    let bit = 1 << event.buttonNumber
    switch event.type {
    case .leftMouseDown, .rightMouseDown, .otherMouseDown:
      observed = bit
    case .leftMouseUp, .rightMouseUp, .otherMouseUp:
      observed &= ~bit
    default:
      break
    }
  }

  static func releasing(_ body: () -> Void) {
    releasingHeld = true
    defer { releasingHeld = false }
    body()
  }
}
