import AppKit

/// ⌘Q 两段式退出（同 Chrome 的「退出前提醒」）：第一下只在窗口中间亮一块「再按一次 ⌘Q 退出」，提示还亮着时
/// 再按一下才真退出。按住不放带出来的自动重复不算第二下——误触多半就是按下去还没松手。
/// 只拦键盘：点菜单里的「退出 Navi」、Dock 的「退出」、注销关机都不经过这里，照常直接退（之后照样过 UpdateGate）。
final class QuitGuard: NSObject {
  static let shared = QuitGuard()
  /// 第一下之后多久内再按算数，也是提示亮着的时长。
  static let window: TimeInterval = 2.5
  static let prompt = "再按一次 ⌘Q 退出"

  enum Decision: Equatable { case quit, arm, ignore }

  /// `now` 与 `armedUntil` 都是开机以来的秒数（NSEvent.timestamp 的口径）。
  static func decide(keyboard: Bool, isRepeat: Bool, now: TimeInterval, armedUntil: TimeInterval) -> Decision {
    guard keyboard else { return .quit }
    if isRepeat { return .ignore }
    return now < armedUntil ? .quit : .arm
  }

  /// 测试换成记一笔；正常就是 NSApp.terminate。
  var terminate: () -> Void = { NSApp.terminate(nil) }
  private var armedUntil: TimeInterval = 0
  private var hud: NSPanel?
  private var hideWork: DispatchWorkItem?

  override init() {
    super.init()
    // 切到别的 app 再回来，上一次的第一下不再算数。
    NotificationCenter.default.addObserver(forName: NSApplication.didResignActiveNotification, object: nil,
                                           queue: .main) { [weak self] _ in self?.disarm() }
  }

  @objc func quit(_ sender: Any?) {
    handle(NSApp.currentEvent)
  }

  func handle(_ event: NSEvent?) {
    let keyboard = event?.type == .keyDown
    let now = event?.timestamp ?? ProcessInfo.processInfo.systemUptime
    switch Self.decide(keyboard: keyboard, isRepeat: keyboard && event?.isARepeat == true, now: now, armedUntil: armedUntil) {
    case .quit:
      disarm()
      terminate()
    case .arm:
      armedUntil = now + Self.window
      show()
    case .ignore:
      break
    }
  }

  var isShowingPrompt: Bool { hud?.isVisible == true }

  private func disarm() {
    armedUntil = 0
    hide(animated: false)
  }

  private func show() {
    let panel = hud ?? makePanel()
    hud = panel
    // 贴在手上那个窗口中间；app 没被激活（没有 key / main 窗口）时退到最前面那个看得见的窗口。
    let host = ([NSApp.keyWindow, NSApp.mainWindow].compactMap { $0 } + NSApp.orderedWindows)
      .first { $0.isVisible && $0 !== panel && $0.parent == nil }
    let area = host?.frame ?? (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame ?? .zero
    let size = panel.frame.size
    panel.setFrameOrigin(NSPoint(x: area.midX - size.width / 2, y: area.midY - size.height / 2))
    if panel.parent !== host {
      panel.parent?.removeChildWindow(panel)
      host?.addChildWindow(panel, ordered: .above)
    }
    if !panel.isVisible { panel.alphaValue = 0 }
    if host == nil { panel.orderFrontRegardless() }
    // 走 animator：正在淡出的那段动画被这一下接管，不会淡完把刚亮起来的提示又收掉。
    NSAnimationContext.runAnimationGroup { context in
      context.duration = 0.12
      panel.animator().alphaValue = 1
    }
    NSAccessibility.post(element: NSApp as Any, notification: .announcementRequested,
                         userInfo: [.announcement: Self.prompt, .priority: NSAccessibilityPriorityLevel.high.rawValue])
    hideWork?.cancel()
    // 提示收掉就是这一轮作废：看不见提示时按下去，永远是新的第一下。
    let work = DispatchWorkItem { [weak self] in
      self?.armedUntil = 0
      self?.hide(animated: true)
    }
    hideWork = work
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.window, execute: work)
  }

  private func hide(animated: Bool) {
    hideWork?.cancel()
    hideWork = nil
    guard let panel = hud, panel.isVisible else { return }
    let finish = { [weak panel] in
      guard let panel, panel.alphaValue == 0 else { return }
      panel.parent?.removeChildWindow(panel)
      panel.orderOut(nil)
    }
    guard animated else {
      panel.alphaValue = 0
      finish()
      return
    }
    NSAnimationContext.runAnimationGroup({ context in
      context.duration = 0.2
      panel.animator().alphaValue = 0
    }, completionHandler: finish)
  }

  private func makePanel() -> NSPanel {
    let label = NSTextField(labelWithString: Self.prompt)
    label.font = .systemFont(ofSize: 24, weight: .semibold)
    label.textColor = .white
    label.translatesAutoresizingMaskIntoConstraints = false
    let box = NSView()
    box.wantsLayer = true
    box.layer?.backgroundColor = NSColor(white: 0, alpha: 0.6).cgColor
    box.layer?.cornerRadius = 18
    box.addSubview(label)
    NSLayoutConstraint.activate([
      label.leadingAnchor.constraint(equalTo: box.leadingAnchor, constant: 36),
      label.trailingAnchor.constraint(equalTo: box.trailingAnchor, constant: -36),
      label.topAnchor.constraint(equalTo: box.topAnchor, constant: 20),
      label.bottomAnchor.constraint(equalTo: box.bottomAnchor, constant: -20),
    ])
    let panel = NSPanel(contentRect: NSRect(origin: .zero, size: box.fittingSize),
                        styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true)
    panel.contentView = box
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = false
    panel.ignoresMouseEvents = true
    panel.isReleasedWhenClosed = false
    panel.hidesOnDeactivate = false
    // 没有窗口可贴（⌘W 关了、只剩菜单栏）时浮在屏幕中间，全屏的空间里也要看得见。
    panel.level = .floating
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient, .ignoresCycle]
    return panel
  }
}
