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

func key(_ characters: String, keyCode: UInt16, modifiers: NSEvent.ModifierFlags, isRepeat: Bool = false) -> NSEvent {
  NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: modifiers, timestamp: ProcessInfo.processInfo.systemUptime,
                   windowNumber: 0, context: nil, characters: characters, charactersIgnoringModifiers: characters,
                   isARepeat: isRepeat, keyCode: keyCode)!
}

func commandQ(isRepeat: Bool = false) -> NSEvent {
  key("q", keyCode: 12, modifiers: .command, isRepeat: isRepeat)
}

func visibleText(in view: NSView) -> [String] {
  ((view as? NSTextField).map { [$0.stringValue] } ?? []) + view.subviews.flatMap(visibleText)
}

func promptPanel() -> NSWindow? {
  NSApp.windows.first { $0 is NSPanel && $0.isVisible }
}

func makeHost() -> NSWindow {
  let window = NSWindow(contentRect: NSRect(x: 200, y: 200, width: 900, height: 600),
                        styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
  window.isReleasedWhenClosed = false
  window.orderFrontRegardless()
  spin(0.05)
  return window
}

// 判定本身：第二下只认提示此刻在不在屏幕上。
typealias D = QuitGuard.Decision
require(QuitGuard.decide(shortcut: false, isRepeat: false, promptOnScreen: false) == D.quit, "不是 ⌘ 快捷键（点菜单 / Dock / 回车选菜单）不拦")
require(QuitGuard.decide(shortcut: true, isRepeat: false, promptOnScreen: false) == D.arm, "第一下只亮提示")
require(QuitGuard.decide(shortcut: true, isRepeat: true, promptOnScreen: true) == D.ignore, "按住不放的自动重复不算第二下")
require(QuitGuard.decide(shortcut: true, isRepeat: false, promptOnScreen: true) == D.quit, "提示在屏幕上时再按一下退出")

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let guardian = QuitGuard.shared
var terminations = 0
guardian.terminate = { terminations += 1 }

var host = makeHost()

// 第一下：不退，窗口正中亮出提示。
guardian.handle(commandQ())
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
guardian.handle(commandQ(isRepeat: true))
require(terminations == 0, "自动重复不该退出")

// 松开再按：退出，提示收掉。
guardian.handle(commandQ())
require(terminations == 1, "提示亮着时第二下要退出")
require(!guardian.isShowingPrompt, "退出时收掉提示")

// 提示到点自己收掉，之后再按一下只是新的第一下。
guardian.handle(commandQ())
spin(QuitGuard.window + 0.5)
require(!guardian.isShowingPrompt, "提示到点自己收掉")
require(promptPanel() == nil, "收掉后面板不留在屏幕上")
guardian.handle(commandQ())
require(terminations == 1, "提示收掉后按下去是新的第一下")
require(guardian.isShowingPrompt, "新的第一下重新亮提示")

// 淡出那一小段：看得见提示就按提示说的办——还在屏幕上就退，已经收掉就重新亮。
spin(QuitGuard.window + 0.08)
let stillOnScreen = guardian.isShowingPrompt
guardian.handle(commandQ())
require(terminations == (stillOnScreen ? 2 : 1), "淡出期间提示在不在屏幕上，和这一下退不退一致（在屏幕上=\(stillOnScreen)）")
terminations = 2
NotificationCenter.default.post(name: NSApplication.didResignActiveNotification, object: app)
require(!guardian.isShowingPrompt, "清场")

// 切走再回来，上一次的第一下作废。
guardian.handle(commandQ())
require(guardian.isShowingPrompt, "切走前先亮着提示")
NotificationCenter.default.post(name: NSApplication.didResignActiveNotification, object: app)
require(!guardian.isShowingPrompt, "切走就收掉提示")
guardian.handle(commandQ())
require(terminations == 2, "切走前的第一下不该和回来后的这一下凑成两下")
NotificationCenter.default.post(name: NSApplication.didResignActiveNotification, object: app)

// 第一下之后 ⌘W 关掉窗口：提示跟着没了，再按 ⌘Q 是新的第一下。
guardian.handle(commandQ())
spin(0.3)
require(guardian.isShowingPrompt && promptPanel()?.parent === host, "关窗前提示贴在窗口上")
host.close()
spin(0.1)
require(!guardian.isShowingPrompt, "窗口关掉，提示跟着收掉")
guardian.handle(commandQ())
require(terminations == 2, "关窗让提示消失后，下一下不该直接退出")
NotificationCenter.default.post(name: NSApplication.didResignActiveNotification, object: app)

// 第一下之后最小化窗口：提示跟着没了，再按 ⌘Q 是新的第一下；窗口从 Dock 回来也不带回旧提示。
host = makeHost()
guardian.handle(commandQ())
spin(0.3)
require(guardian.isShowingPrompt && promptPanel()?.parent === host, "最小化前提示贴在窗口上")
host.miniaturize(nil)
let deadline = Date().addingTimeInterval(5)
while !host.isMiniaturized && Date() < deadline { spin(0.05) }
require(host.isMiniaturized, "测试窗口没能最小化")
spin(0.1)
require(!guardian.isShowingPrompt, "窗口最小化，提示跟着收掉")
guardian.handle(commandQ())
require(terminations == 2, "最小化让提示消失后，下一下不该直接退出")
NotificationCenter.default.post(name: NSApplication.didResignActiveNotification, object: app)
host.deminiaturize(nil)
let back = Date().addingTimeInterval(5)
while host.isMiniaturized && Date() < back { spin(0.05) }
spin(0.3)
require(!guardian.isShowingPrompt && promptPanel() == nil, "窗口回来时不带回旧提示")

// 不是 ⌘ 快捷键的退出照常直接退：方向键 + 回车选菜单、点菜单、Dock / 系统发来的退出。
guardian.handle(key("\r", keyCode: 36, modifiers: []))
require(terminations == 3, "回车选中菜单里的退出不拦")
let click = NSEvent.mouseEvent(with: .leftMouseUp, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: 0,
                               context: nil, eventNumber: 0, clickCount: 1, pressure: 0)
guardian.handle(click)
require(terminations == 4, "点菜单退出不拦")
guardian.handle(nil)
require(terminations == 5, "没有当前事件（Dock / 系统发来的退出）不拦")

// 窗口都关了（⌘W 之后只剩菜单栏）：提示浮在屏幕中间。
host.close()
spin(0.1)
guardian.handle(commandQ())
spin(0.3)
require(guardian.isShowingPrompt, "没有窗口时也要亮提示")
require(promptPanel()?.parent == nil, "没有窗口时提示独立浮着")
guardian.handle(commandQ())
require(terminations == 6, "没有窗口时第二下照样退出")

print("PASS: ⌘Q 第一下只亮「\(QuitGuard.prompt)」，提示在屏幕上时再按才退出；自动重复、到点收掉、切走、关窗、最小化都不凑数，非 ⌘ 快捷键的退出不拦")
