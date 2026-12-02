import AppKit
import Sparkle

/// 设置页「桌面应用」那一节背后是什么（AppBridge 只管收发）：和应用菜单「Navi」里那几项同一段代码、同一份状态。
enum DesktopAppActions {
  static func install(_ delegate: AppDelegate) {
    AppBridge.state = state
    AppBridge.perform = { [weak delegate] action, window in
      switch action {
      case "toggleLogin": delegate?.toggleLoginService(nil)
      case "toggleRemote": if NaviConfig.isLocal { delegate?.toggleOtherDevices(nil) }
      case "checkUpdates": (AppUpdater.shared.menuTarget as? SPUStandardUpdaterController)?.checkForUpdates(nil)
      case "checkMcp": if NaviConfig.isLocal { HostMcpSetup.check(window: window) }
      case "revealLogs": RuntimeLog.reveal()
      default: break
      }
    }
  }

  private static func state() -> [String: Any] {
    let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? NaviConfig.bundleVersion
    return [
      "platform": "mac",
      "version": version,
      "local": NaviConfig.isLocal,
      "updates": AppUpdater.shared.menuTarget != nil,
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
