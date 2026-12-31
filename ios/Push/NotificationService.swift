import UserNotifications

/// 通知弹出来之前，系统先交到这里：解开封着的内容再显示。解不开就原样放过去，那是一句不含内容的话。
final class NotificationService: UNNotificationServiceExtension {
    override func didReceive(_ request: UNNotificationRequest, withContentHandler show: @escaping (UNNotificationContent) -> Void) {
        guard let sealed = request.content.userInfo["sealed"] as? String, let key = SealKey.load(), let content = PushContent(sealed: sealed, key: key),
              let shown = request.content.mutableCopy() as? UNMutableNotificationContent else { return show(request.content) }
        shown.title = content.title
        shown.subtitle = content.subtitle ?? ""
        shown.body = content.body
        shown.threadIdentifier = content.thread
        shown.userInfo = content.userInfo
        show(shown)
    }
}
