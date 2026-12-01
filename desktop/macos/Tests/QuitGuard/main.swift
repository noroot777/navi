import AppKit

func require(_ condition: @autoclosure () -> Bool, _ message: String) {
  guard condition() else {
    fputs("FAIL: \(message)\n", stderr)
    exit(1)
  }
}

func spin(_ seconds: TimeInterval) {
  RunLoop.main.run(until: Date().addingTimeInterval(seconds))
}

func commandQ(at timestamp: TimeInterval, isRepeat: Bool = false) -> NSEvent {
  NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .command, timestamp: timestamp, windowNumber: 0,
                   context: nil, characters: "q", charactersIgnoringModifiers: "q", isARepeat: isRepeat, keyCode: 12)!
}

func visibleText(in view: NSView) -> [String] {
  ((view as? NSTextField).map { [$0.stringValue] } ?? []) + view.subviews.flatMap(visibleText)
}

func promptPanel() -> NSWindow? {
  NSApp.windows.first { $0 is NSPanel && $0.isVisible }
}

// 判定本身。
typealias D = QuitGuard.Decision
require(QuitGuard.decide(keyboard: false, isRepeat: false, now: 10, armedUntil: 0) == D.quit, "点菜单 / Dock 退出不拦")
require(QuitGuard.decide(keyboard: true, isRepeat: false, now: 10, armedUntil: 0) == D.arm, "第一下只亮提示")
require(QuitGuard.decide(keyboard: true, isRepeat: true, now: 10, armedUntil: 12) == D.ignore, "按住不放的自动重复不算第二下")
require(QuitGuard.decide(keyboard: true, isRepeat: false, now: 11, armedUntil: 12) == D.quit, "提示亮着时再按一下退出")
require(QuitGuard.decide(keyboard: true, isRepeat: false, now: 12.5, armedUntil: 12) == D.arm, "提示过期后按下去重新算第一下")

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let guardian = QuitGuard.shared
var terminations = 0
guardian.terminate = { terminations += 1 }

let host = NSWindow(contentRect: NSRect(x: 200, y: 200, width: 900, height: 600), styleMask: [.titled],
                    backing: .buffered, defer: false)
host.isReleasedWhenClosed = false
host.orderFrontRegardless()
spin(0.05)

// 第一下：不退，窗口正中亮出提示。
guardian.handle(commandQ(at: 100))
spin(0.3)
require(terminations == 0, "第一下不该退出")
require(guardian.isShowingPrompt, "第一下要亮提示")
guard let panel = promptPanel() else { require(false, "找不到提示面板"); exit(1) }
require(panel.parent === host, "提示贴在窗口上，跟着窗口走")
require(abs(panel.frame.midX - host.frame.midX) < 1 && abs(panel.frame.midY - host.frame.midY) < 1, "提示在窗口正中")
require(panel.ignoresMouseEvents, "提示不挡鼠标")
require(visibleText(in: panel.contentView!) == [QuitGuard.prompt], "提示只写一句：\(visibleText(in: panel.contentView!))")
require(panel.alphaValue > 0.99, "提示淡入完成")

// 按住不放：自动重复不算第二下。
guardian.handle(commandQ(at: 100.6, isRepeat: true))
require(terminations == 0, "自动重复不该退出")

// 松开再按：退出，提示收掉。
guardian.handle(commandQ(at: 101.2))
require(terminations == 1, "提示亮着时第二下要退出")
require(!guardian.isShowingPrompt, "退出时收掉提示")

// 过了时限再按，重新算第一下。
guardian.handle(commandQ(at: 200))
guardian.handle(commandQ(at: 200 + QuitGuard.window + 0.1))
require(terminations == 1, "隔太久的第二下不算")
require(guardian.isShowingPrompt, "隔太久的那下重新亮提示")

// 切走再回来，上一次的第一下作废。
NotificationCenter.default.post(name: NSApplication.didResignActiveNotification, object: app)
require(!guardian.isShowingPrompt, "切走就收掉提示")
guardian.handle(commandQ(at: 300))
NotificationCenter.default.post(name: NSApplication.didResignActiveNotification, object: app)
guardian.handle(commandQ(at: 300.5))
require(terminations == 1, "切走前的第一下不该和回来后的这一下凑成两下")

// 提示到点自己收掉，之后再按一下也只是新的第一下（哪怕事件时间戳还在时限内）。
spin(QuitGuard.window + 0.5)
require(!guardian.isShowingPrompt, "提示到点自己收掉")
require(promptPanel() == nil, "收掉后面板不留在屏幕上")
guardian.handle(commandQ(at: 301))
require(terminations == 1, "提示收掉后按下去是新的第一下")

// 鼠标点菜单、Dock 退出（当前事件不是按键）照常直接退。
let click = NSEvent.mouseEvent(with: .leftMouseUp, location: .zero, modifierFlags: [], timestamp: 400, windowNumber: 0,
                               context: nil, eventNumber: 0, clickCount: 1, pressure: 0)
guardian.handle(click)
require(terminations == 2, "点菜单退出不拦")
guardian.handle(nil)
require(terminations == 3, "没有当前事件（Dock / 系统发来的退出）不拦")

// 窗口都关了（⌘W 之后只剩菜单栏）：提示浮在屏幕中间。
host.orderOut(nil)
guardian.handle(commandQ(at: 500))
spin(0.3)
require(guardian.isShowingPrompt, "没有窗口时也要亮提示")
require(promptPanel()?.parent == nil, "没有窗口时提示独立浮着")
guardian.handle(commandQ(at: 501))
require(terminations == 4, "没有窗口时第二下照样退出")

print("PASS: ⌘Q 第一下只亮「\(QuitGuard.prompt)」，提示亮着时再按才退出；自动重复、过期、切走都不凑数，点菜单 / Dock 退出不拦")
