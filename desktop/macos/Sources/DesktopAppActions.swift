import AppKit
import Sparkle

/// 设置页「桌面应用」「关于与更新」两节背后是什么（AppBridge 只管收发）：和应用菜单「Navi」里那几项同一段代码、同一份状态。
enum DesktopAppActions {
  static func install(_ delegate: AppDelegate) {
    AppBridge.state = state
    // 「安装更新…」「切换新版服务…」那一项随这道闸出没、改名，开着的设置页跟着变。
    UpdateGate.shared.onPhaseChanged = AppBridge.notifyChanged
    AppBridge.perform = { [weak delegate] action, window in
      switch action {
      case "toggleLogin": delegate?.toggleLoginService(nil)
      case "toggleRemote": if NaviConfig.isLocal { delegate?.toggleOtherDevices(nil) }
      case "checkUpdates": (AppUpdater.shared.menuTarget as? SPUStandardUpdaterController)?.checkForUpdates(nil)
      case "resumeUpdate": UpdateGate.shared.reconsider()
      case "checkMcp": if NaviConfig.isLocal { HostMcpSetup.check(window: window) }
      case "revealLogs": RuntimeLog.reveal()
      default: break
      }
    }
  }

  private static func state() -> [String: Any] {
    let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? NaviConfig.bundleVersion
    let gate = UpdateGate.shared
    return [
      "platform": "mac",
      "version": version,
      "local": NaviConfig.isLocal,
      "updates": AppUpdater.shared.menuTarget != nil,
      "pendingUpdate": gate.hasPending ? gate.pendingMenuTitle : NSNull(),
      "dataDir": NaviConfig.isLocal ? NaviConfig.dataURL.path : NSNull(),
      "service": NaviConfig.baseURL.absoluteString,
      "login": ["checked": LoginService.isEnabled, "enabled": true],
      "remote": [
        "checked": NaviConfig.allowsOtherDevices,
        "enabled": NaviConfig.isLocal && !RemoteAccessSwitch.busy,
        "pending": ServedInstance.networkPending,
      ],
      "mcp": NaviConfig.isLocal,
    ]
  }
}
