import AppKit

/// ⌘Q 两段式退出（同 Chrome 的「退出前提醒」）：第一下只在窗口中间亮一块「再按一次 ⌘Q 退出」，提示还在屏幕上时
/// 再按一下才真退出。按住不放带出来的自动重复不算第二下——误触多半就是按下去还没松手。
/// 只拦 ⌘ 快捷键：点菜单里的「退出 Navi」、用方向键 + 回车选它、Dock 的「退出」、注销关机都不经过这里，照常直接退
/// （之后照样过 UpdateGate）。
final class QuitGuard: NSObject {
  static let shared = QuitGuard()
  /// 提示亮多久。
  static let window: TimeInterval = 2.5
  static let prompt = "再按一次 ⌘Q 退出"

  enum Decision: Equatable { case quit, arm, ignore }

  /// 第二下算不算数只看提示此刻在不在屏幕上，没有另记的时限：提示被到点收掉、跟着窗口关掉 / 最小化、切走时收掉，
  /// 无论哪条路让它看不见，下一下都是新的第一下；反过来只要还看得见（包括正在淡出），用户读到的就是「再按一次退出」。
  static func decide(shortcut: Bool, isRepeat: Bool, promptOnScreen: Bool) -> Decision {
    guard shortcut else { return .quit }
    if isRepeat { return .ignore }
    return promptOnScreen ? .quit : .arm
  }

  /// 测试换成记一笔；正常就是 NSApp.terminate。
  var terminate: () -> Void = { NSApp.terminate(nil) }
  private var hud: NSPanel?
  private var hideWork: DispatchWorkItem?
  /// 每亮一次提示加一：淡出动画的完成回调可能晚到，碰上的已经是后来重新亮起的那块提示，不能把它收掉。
  private var generation = 0

  override init() {
    super.init()
    let center = NotificationCenter.default
    // 切到别的 app 再回来，上一次的第一下不再算数。
    center.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
      self?.hide(animated: false)
    }
    // 提示贴着的窗口关了 / 最小化了，提示跟着收掉：不留在关掉的窗口上，窗口从 Dock 回来时也不会把旧提示带回来。
    for name in [NSWindow.willCloseNotification, NSWindow.didMiniaturizeNotification] {
      center.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
        guard let self, let parent = self.hud?.parent, note.object as? NSWindow === parent else { return }
        self.hide(animated: false)
      }
    }
  }

  @objc func quit(_ sender: Any?) {
    handle(NSApp.currentEvent)
  }

  func handle(_ event: NSEvent?) {
    let shortcut = event?.type == .keyDown && event?.modifierFlags.contains(.command) == true
    switch Self.decide(shortcut: shortcut, isRepeat: shortcut && event?.isARepeat == true, promptOnScreen: isShowingPrompt) {
    case .quit:
      hide(animated: false)
      terminate()
    case .arm:
      show()
    case .ignore:
      break
    }
  }

  /// 子窗口跟着关掉 / 最小化的宿主一起看不见，宿主那头一并核对，不靠通知有没有先到。
  var isShowingPrompt: Bool {
    guard let hud, hud.isVisible else { return false }
    guard let host = hud.parent else { return true }
    return host.isVisible && !host.isMiniaturized
  }

  private func show() {
    let panel = hud ?? makePanel()
    hud = panel
    generation += 1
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
    NSAnimationContext.runAnimationGroup { context in
      context.duration = 0.12
      panel.animator().alphaValue = 1
    }
    NSAccessibility.post(element: NSApp as Any, notification: .announcementRequested,
                         userInfo: [.announcement: Self.prompt, .priority: NSAccessibilityPriorityLevel.high.rawValue])
    hideWork?.cancel()
    let work = DispatchWorkItem { [weak self] in self?.hide(animated: true) }
    hideWork = work
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.window, execute: work)
  }

  private func hide(animated: Bool) {
    hideWork?.cancel()
    hideWork = nil
    // 宿主关掉 / 最小化后提示自己已经看不见，但还挂在宿主上：照样摘下来，不然宿主回来时把它一起带回来。
    guard let panel = hud, panel.isVisible || panel.parent != nil else { return }
    let shown = generation
    let finish = { [weak self, weak panel] in
      guard let self, let panel, shown == self.generation else { return }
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
