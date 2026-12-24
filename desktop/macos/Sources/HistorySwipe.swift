import AppKit
import WebKit

/// 触摸板双指横扫 = 后退 / 前进。页面一动不动，只从正文那一侧的边上跟着手滑出一颗箭头，划过了松手才走。
///
/// WebKit 自带的那套（allowsBackForwardNavigationGestures）是给上一页拍张照、把当前整页推开，露出底下的照片，
/// 没有只关动画的开关；Navi 的页面是铺满一屏的外壳，后退常常只换其中一块，整窗跟着平移就很突兀。所以不用它，
/// 手势在这里认。起止取自 NSEvent 的 phase（页面里的 wheel 事件没有）；横着划的时候页面自己有没有东西要滚，
/// 只有页面知道，手指一落下就问一次。
/// 正文在哪也一并问来：页面用 `data-swipe-area` 标出它，箭头贴着它的左右边，不压在两旁的侧栏上；没标的页面按整扇窗算。
final class HistorySwipe: NSObject, WKScriptMessageHandler {
  enum Direction { case back, forward }

  /// 横着走出这么远（点）才认它是横扫；先竖着走出这么远就是在滚页面，这一次不再改判。
  static let recognition: CGFloat = 15
  /// 走到这么远松手就走。
  static let commitment: CGFloat = 90
  /// 没走到、但松手时还在快速往那边划，也算：至少走出这么远、有这么快（点/秒）。
  static let flick: (distance: CGFloat, speed: CGFloat) = (40, 500)
  /// 松手时页面还没答上来（正忙）：最多再等这么久，晚了就当没划过。
  static let patience: TimeInterval = 0.5

  /// 系统设置「触控板 › 更多手势 › 在页面之间轻扫」。测试里固定打开。
  static var isEnabled: () -> Bool = { NSEvent.isSwipeTrackingFromScrollEventsEnabled }

  private final class Gesture {
    var x: CGFloat = 0
    var y: CGFloat = 0
    var speed: CGFloat = 0
    var lastMoved: TimeInterval = 0
    /// 页面让不让：nil = 还没答。
    var allowed: Set<Direction>?
    var direction: Direction?
    var releasedAt: TimeInterval?
    /// 正文的左右边（webView 里的点），nil = 页面没标。
    var area: ClosedRange<CGFloat>?
  }

  private struct Answer {
    var directions: Set<Direction> = []
    var area: ClosedRange<CGFloat>?
  }

  let indicator = HistorySwipeIndicator()
  private weak var webView: WKWebView?
  private var gesture: Gesture?
  /// 这一次已经认作横扫：剩下的位移和松手后的惯性都不再交给页面，免得换过去的那一页接着滚。
  private var claimed = false
  /// 最近一个报过「指针进来了」的内嵌页面（跨源的预览，外层看不进去）。指针挪去不会报的那些（PDF、关了脚本的
  /// 预览）时它还是旧的，所以问它时带上外层看到的是第几个，不是它就不作答。
  private var hoveredFrame: WKFrameInfo?

  init(webView: WKWebView) {
    self.webView = webView
    super.init()
    webView.allowsBackForwardNavigationGestures = false
    webView.configuration.userContentController.add(WeakMessageHandler(self), contentWorld: Self.world, name: "naviHistorySwipe")
  }

  // MARK: 认手势

  /// 返回 true = 这一下不再交给页面。
  func handle(_ event: NSEvent) -> Bool {
    if event.type == .swipe { return jump(event) }
    guard event.hasPreciseScrollingDeltas else { return false }
    if event.phase.contains(.began) {
      begin(event)
      move(event)
      return false
    }
    if event.phase.contains(.changed) {
      move(event)
      return claimed
    }
    if event.phase.contains(.ended) {
      release(event)
      return false
    }
    if event.phase.contains(.cancelled) {
      drop()
      return false
    }
    return claimed && !event.momentumPhase.isEmpty
  }

  /// 系统设成三指轻扫时发来的是一次性的事件，没有过程可跟，直接走（WebKit 自带的那套关掉后它也不管这个了）。
  private func jump(_ event: NSEvent) -> Bool {
    guard event.deltaX != 0 else { return false }
    let direction: Direction = event.deltaX > 0 ? .back : .forward
    if webView?.fullscreenState == .notInFullscreen, canGo(direction) { go(direction) }
    return true
  }

  private func begin(_ event: NSEvent) {
    drop()
    claimed = false
    guard let webView, Self.isEnabled(), webView.fullscreenState == .notInFullscreen,
          webView.canGoBack || webView.canGoForward else { return }
    let started = Gesture()
    gesture = started
    askPage(at: webView.convert(event.locationInWindow, from: nil)) { [weak self] answer in
      guard let self, self.gesture === started else { return }
      started.allowed = answer.directions
      started.area = answer.area
      self.update(started)
      if let releasedAt = started.releasedAt { self.settle(started, at: releasedAt) }
    }
  }

  private func move(_ event: NSEvent) {
    guard let gesture, gesture.releasedAt == nil else { return }
    // 按着修饰键的滚动另有意思（Shift 把竖滚变成横滚），不是横扫。
    if gesture.direction == nil, !event.modifierFlags.isDisjoint(with: [.shift, .control, .option, .command]) { return drop() }
    if gesture.lastMoved > 0 {
      // 两条事件可能挨得极近，间隔按一帧（120Hz）垫底，否则一两点的位移也会算成飞快。
      let elapsed = max(event.timestamp - gesture.lastMoved, 1.0 / 120)
      gesture.speed = gesture.speed * 0.4 + event.scrollingDeltaX / elapsed * 0.6
    }
    gesture.lastMoved = event.timestamp
    gesture.x += event.scrollingDeltaX
    gesture.y += event.scrollingDeltaY
    update(gesture)
  }

  private func update(_ gesture: Gesture) {
    if gesture.direction == nil {
      if abs(gesture.y) >= Self.recognition, abs(gesture.x) < abs(gesture.y) * 2 { return drop() }
      guard abs(gesture.x) >= Self.recognition, abs(gesture.x) >= abs(gesture.y) * 2, let allowed = gesture.allowed else { return }
      let direction: Direction = gesture.x > 0 ? .back : .forward
      guard allowed.contains(direction), canGo(direction) else { return drop() }
      gesture.direction = direction
      claimed = true
    }
    guard let direction = gesture.direction else { return }
    indicator.track(direction, progress: distance(gesture, direction) / Self.commitment, in: gesture.area, dark: isPageDark)
  }

  private func release(_ event: NSEvent) {
    guard let gesture else { return }
    // 停住了再抬手：最后那点速度不作数。
    if event.timestamp - gesture.lastMoved > 0.1 { gesture.speed = 0 }
    let now = ProcessInfo.processInfo.systemUptime
    gesture.releasedAt = now
    if gesture.allowed != nil { settle(gesture, at: now) }
  }

  private func settle(_ gesture: Gesture, at releasedAt: TimeInterval) {
    guard let direction = gesture.direction, ProcessInfo.processInfo.systemUptime - releasedAt < Self.patience else { return drop() }
    let distance = distance(gesture, direction)
    let speed = direction == .back ? gesture.speed : -gesture.speed
    guard distance >= Self.commitment || (distance >= Self.flick.distance && speed >= Self.flick.speed), canGo(direction) else { return drop() }
    self.gesture = nil
    indicator.dismiss(committed: true)
    go(direction)
  }

  private func go(_ direction: Direction) {
    if direction == .back { webView?.goBack() } else { webView?.goForward() }
  }

  private func drop() {
    gesture = nil
    indicator.dismiss(committed: false)
  }

  private func distance(_ gesture: Gesture, _ direction: Direction) -> CGFloat {
    max(0, direction == .back ? gesture.x : -gesture.x)
  }

  private func canGo(_ direction: Direction) -> Bool {
    (direction == .back ? webView?.canGoBack : webView?.canGoForward) ?? false
  }

  /// 页面的明暗可以和系统外观不同，箭头跟页面走。
  private var isPageDark: Bool {
    guard let webView else { return false }
    guard let color = webView.themeColor?.usingColorSpace(.sRGB) else { return NaviPalette.isDark(webView.effectiveAppearance) }
    return 0.299 * color.redComponent + 0.587 * color.greenComponent + 0.114 * color.blueComponent < 0.5
  }

  // MARK: 问页面

  private static let world = WKContentWorld.world(name: "NaviHistorySwipe")

  /// 指针底下，页面肯把哪几个方向让出来。答不上来（脚本出错、页面没了）按都不让算。
  private func askPage(at point: NSPoint, then reply: @escaping (Answer) -> Void) {
    guard let webView else { return }
    let scale = max(webView.pageZoom * webView.magnification, 0.1)
    ask(in: nil, ["x": point.x / scale, "y": point.y / scale, "within": NSNull()]) { [weak self] outer in
      var answer = Answer(directions: Self.directions(outer))
      if let edges = outer["area"] as? [Double], edges.count == 2, edges[0] <= edges[1] { answer.area = edges[0] * scale...edges[1] * scale }
      guard let index = outer["frame"] as? Int else { return reply(answer) }
      guard let self, let frame = self.hoveredFrame else { return reply(Answer()) }
      self.ask(in: frame, ["x": NSNull(), "y": NSNull(), "within": index]) { inner in
        // 内嵌页面里再套一层、又没报上来的，看不见就不动。
        answer.directions.formIntersection(inner["frame"] is Int ? [] : Self.directions(inner))
        reply(answer)
      }
    }
  }

  private func ask(in frame: WKFrameInfo?, _ arguments: [String: Any], then reply: @escaping ([String: Any]) -> Void) {
    webView?.callAsyncJavaScript(Self.question, arguments: arguments, in: frame, in: Self.world) { result in
      reply((try? result.get()) as? [String: Any] ?? [:])
    }
  }

  private static func directions(_ answer: [String: Any]) -> Set<Direction> {
    var directions: Set<Direction> = []
    if answer["back"] as? Bool == true { directions.insert(.back) }
    if answer["forward"] as? Bool == true { directions.insert(.forward) }
    return directions
  }

  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    hoveredFrame = message.frameInfo
  }

  /// 每个内嵌页面里都跑：记着指针在哪，指针进来时报一声（外层问不到跨源的里面，得知道该去问谁）。
  static var frameScript: WKUserScript {
    WKUserScript(source: """
      if (window !== window.top) {
        const note = (event) => { globalThis.pointer = { x: event.clientX, y: event.clientY }; };
        addEventListener("mousemove", note, { capture: true, passive: true });
        addEventListener("mouseover", (event) => { note(event); webkit.messageHandlers.naviHistorySwipe.postMessage(null); }, { capture: true, passive: true });
      }
      """, injectionTime: .atDocumentStart, forMainFrameOnly: false, in: world)
  }

  /// 从指针底下那个元素往外走，看有没有谁要用掉横向的滚动：
  ///  · 还能往那边滚的；
  ///  · 横向滚得动、又声明了 overscroll-behavior 的 —— 它说了滚到头也不往外传；
  ///  · 自己处理滚轮的（看图时滚轮是缩放）：看紧跟着的那一下有没有被 preventDefault。
  /// 捏合放大时 elementFromPoint 和 innerWidth 都已经按看得见的那一块算，整页的宽度要取 clientWidth。
  /// area：正文的左右边。标了几处取最里面摆出来的（开着右侧面板时，它左边那一块才是正文）。它再窄也还是正文，
  /// 换成外面那块就把侧栏包进来了；放不放得下由画箭头的那边迁就。
  /// frame / within：内嵌页面是 window 里的第几个，跨源也读得到，用来对上「外层指着的」和「正在答的」是同一个。
  private static let question = """
    const view = window.visualViewport;
    const zoomed = view && view.scale > 1.01;
    if (within !== null) {
      let outermost = window;
      while (outermost.parent !== top) outermost = outermost.parent;
      if (top[within] !== outermost) return {};
    }
    if (x === null) ({ x, y } = globalThis.pointer ?? { x: -1, y: -1 });
    let target = document.elementFromPoint(x, y);
    while (target?.shadowRoot?.elementFromPoint(x, y) && target.shadowRoot.elementFromPoint(x, y) !== target) {
      target = target.shadowRoot.elementFromPoint(x, y);
    }
    // 插件（PDF）里面怎么滚看不见。
    if (!target || target.matches("embed, object")) return {};
    const frame = target instanceof HTMLIFrameElement
      ? Array.from({ length: top.length }, (_, index) => top[index]).indexOf(target.contentWindow) : null;
    let left = Boolean(zoomed && view.offsetLeft > 1);
    let right = Boolean(zoomed && view.offsetLeft + view.width < document.documentElement.clientWidth - 1);
    for (let node = target; node; node = node.assignedSlot ?? node.parentElement ?? node.getRootNode().host) {
      const range = node.scrollWidth - node.clientWidth;
      if (range <= 1 || !node.clientWidth) continue;
      const style = getComputedStyle(node);
      const scrolls = ["auto", "scroll"].includes(style.overflowX) || node instanceof HTMLInputElement
        || (node === document.scrollingElement && style.overflowX === "visible");
      if (!scrolls) continue;
      const position = style.direction === "rtl" ? range + node.scrollLeft : node.scrollLeft;
      if (position > 1 || style.overscrollBehaviorX !== "auto") left = true;
      if (position < range - 1 || style.overscrollBehaviorX !== "auto") right = true;
    }
    // 赶在等滚轮之前量：放大时划到头，页面会先弹出去一点。
    const content = [...document.querySelectorAll("[data-swipe-area]")].filter((node) => node.getClientRects().length).pop()?.getBoundingClientRect();
    const area = content ? [content.left, content.right].map((edge) => Math.min(Math.max(edge, 0), innerWidth)) : null;
    const taken = frame === null && !(left && right) && await new Promise((resolve) => {
      addEventListener("wheel", (event) => setTimeout(() => resolve(event.defaultPrevented)), { capture: true, passive: true, once: true });
      setTimeout(() => resolve(false), 100);
    });
    return { back: !left && !taken, forward: !right && !taken, frame, area };
    """
}

/// 贴着正文的边滑出来的那颗圆箭头；划够了变成实心。只画，不接任何事件。
/// 这一层本身铺满正文那一段、裁掉伸到外面的部分：箭头从正文边上露出来，不从旁边的侧栏上滑过去。
final class HistorySwipeIndicator: NSView {
  private static let inset: CGFloat = 14

  private(set) var direction = HistorySwipe.Direction.back
  private(set) var isShown = false
  let arrow = HistorySwipeArrow()
  var armed: Bool { arrow.armed }

  init() {
    super.init(frame: .zero)
    isHidden = true
    wantsLayer = true
    clipsToBounds = true
    addSubview(arrow)
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

  override func hitTest(_ point: NSPoint) -> NSView? { nil }
  override func isAccessibilityElement() -> Bool { false }

  /// area = 正文的左右边，nil 按整扇窗算。
  func track(_ direction: HistorySwipe.Direction, progress: CGFloat, in area: ClosedRange<CGFloat>?, dark: Bool) {
    guard let host = superview else { return }
    isShown = true
    self.direction = direction
    appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
    let area = area ?? 0...host.bounds.width
    frame = NSRect(x: area.lowerBound, y: 0, width: area.upperBound - area.lowerBound, height: host.bounds.height)
    isHidden = false
    arrow.show(direction, armed: progress >= 1)
    place(min(progress, 1), animated: false)
  }

  func dismiss(committed: Bool) {
    guard isShown else { return }
    isShown = false
    arrow.show(direction, armed: committed)
    // 走了就在原地淡掉，没走就缩回边上。
    place(committed ? 1 : 0, animated: true)
  }

  private func place(_ progress: CGFloat, animated: Bool) {
    let size = HistorySwipeArrow.size
    // 正文窄到放不下整段留白时往里收，箭头停在正中，不伸到另一边的侧栏上。
    let inset = min(Self.inset, max(0, (bounds.width - size) / 2))
    let travel = (size + inset) * progress - size
    let origin = NSPoint(x: direction == .back ? travel : bounds.width - size - travel,
                         y: ((bounds.height - size) / 2).rounded())
    // 时长 0 也走动画通道：上一次收回还没放完时，直接设值会被它接着改。
    NSAnimationContext.runAnimationGroup({ context in
      context.duration = animated ? 0.2 : 0
      arrow.animator().setFrameOrigin(origin)
      arrow.animator().alphaValue = animated ? 0 : min(1, progress * 2)
    }, completionHandler: { [weak self] in
      guard let self, !self.isShown else { return }
      self.isHidden = true
    })
  }
}

final class HistorySwipeArrow: NSView {
  static let size: CGFloat = 36

  private var direction = HistorySwipe.Direction.back
  private(set) var armed = false

  init() {
    super.init(frame: NSRect(x: 0, y: 0, width: Self.size, height: Self.size))
    wantsLayer = true
    let shadow = NSShadow()
    shadow.shadowColor = NSColor.black.withAlphaComponent(0.18)
    shadow.shadowBlurRadius = 8
    shadow.shadowOffset = NSSize(width: 0, height: -2)
    self.shadow = shadow
    layer?.masksToBounds = false
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

  override func isAccessibilityElement() -> Bool { false }

  func show(_ direction: HistorySwipe.Direction, armed: Bool) {
    self.direction = direction
    self.armed = armed
    needsDisplay = true
  }

  override func draw(_ dirtyRect: NSRect) {
    let circle = NSBezierPath(ovalIn: bounds.insetBy(dx: 0.5, dy: 0.5))
    (armed ? NaviPalette.ink : NaviPalette.panel).setFill()
    circle.fill()
    if !armed {
      NaviPalette.line.setStroke()
      circle.stroke()
    }
    let style = NSImage.SymbolConfiguration(pointSize: 14, weight: .medium)
      .applying(.init(paletteColors: [armed ? NaviPalette.panel : NaviPalette.ink]))
    guard let arrow = NSImage(systemSymbolName: direction == .back ? "arrow.left" : "arrow.right", accessibilityDescription: nil)?
      .withSymbolConfiguration(style) else { return }
    arrow.draw(in: NSRect(x: (bounds.width - arrow.size.width) / 2, y: (bounds.height - arrow.size.height) / 2,
                          width: arrow.size.width, height: arrow.size.height))
  }
}
