import AppKit

enum MacArchitecture {
  // Finder 拖拽安装只复制文件，第一次执行应用才有机会检查。转译下 uname 仍会报 x86_64。
  static var isTranslated: Bool {
    var translated: Int32 = 0
    var size = MemoryLayout.size(ofValue: translated)
    return sysctlbyname("sysctl.proc_translated", &translated, &size, nil, 0) == 0 && translated == 1
  }

  static func checkAtLaunch() {
    guard isTranslated else { return }
    let title = "这台 Mac 需要 Apple 芯片版 Navi"
    let message = "你下载的是 Intel 版。请重新下载文件名不含「-intel」的 Navi 安装包，替换「应用程序」里的 Navi。"
    let releases = URL(string: "https://github.com/noroot777/navi/releases/latest")!
    FileHandle.standardError.write(Data("\(title)\n\(message)\n\(releases)\n".utf8))
    if !CommandLine.arguments.contains("--start-server") {
      NSApplication.shared.setActivationPolicy(.regular)
      NSApp.activate(ignoringOtherApps: true)
      let alert = NSAlert()
      alert.messageText = title
      alert.informativeText = message
      alert.addButton(withTitle: "打开下载页")
      alert.addButton(withTitle: "退出")
      if alert.runModal() == .alertFirstButtonReturn {
        NSWorkspace.shared.open(releases)
      }
    }
    exit(1)
  }
}
