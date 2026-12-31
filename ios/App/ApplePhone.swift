import UIKit
import UserNotifications

/// 系统通知要的那几下，都在苹果的接口上。
@MainActor
final class ApplePhone: PushPhone {
    static let shared = ApplePhone()

    /// 令牌自己变了（没在问的时候系统送来一个新的）。
    var changed: () -> Void = {}
    private var last: String?
    private var waiting: [CheckedContinuation<String, any Error>] = []

    private var center: UNUserNotificationCenter { .current() }

    var name: String { UIDevice.current.name }

    let environment: PushEnvironment = {
        #if targetEnvironment(simulator)
        .development
        #else
        PushEnvironment(profile: Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision").flatMap { try? Data(contentsOf: $0) })
        #endif
    }()

    func permission() async -> PushPermission {
        switch await center.notificationSettings().authorizationStatus {
        case .notDetermined: .undecided
        case .denied: .denied
        default: .allowed
        }
    }

    func ask() async { _ = try? await center.requestAuthorization(options: [.alert, .sound]) }

    /// 没有网时苹果那边一直不回，等一会儿就算没拿到，下次再来。
    func token() async throws -> String {
        let limit = Task {
            try await Task.sleep(for: .seconds(15))
            answer(.failure(Said("没拿到苹果的推送令牌，检查一下网络")))
        }
        defer { limit.cancel() }
        return try await withCheckedThrowingContinuation {
            waiting.append($0)
            UIApplication.shared.registerForRemoteNotifications()
        }
    }

    func silence() {
        UIApplication.shared.unregisterForRemoteNotifications()
        last = nil
        answer(.failure(CancellationError()))
    }

    func sweep() { center.removeAllDeliveredNotifications() }

    /// 打开了这条任务，通知中心里它的那几条就不用留了。
    func sweep(_ note: PushNote) async {
        let read = await center.deliveredNotifications().filter { PushNote($0.request.content.userInfo) == note }
        center.removeDeliveredNotifications(withIdentifiers: read.map(\.request.identifier))
    }

    /// 有页面、弹窗盖在上面。
    static var isCovered: Bool {
        UIApplication.shared.connectedScenes.contains { ($0 as? UIWindowScene)?.keyWindow?.rootViewController?.presentedViewController != nil }
    }

    fileprivate func arrived(_ data: Data) {
        let token = data.map { String(format: "%02x", $0) }.joined()
        let asked = !waiting.isEmpty, new = token != last
        last = token
        answer(.success(token))
        if !asked, new { changed() }
    }

    fileprivate func failed(_ error: any Error) { answer(.failure(Said("没拿到苹果的推送令牌：\(error.localizedDescription)"))) }

    private func answer(_ result: Result<String, any Error>) {
        let asked = waiting
        waiting = []
        for one in asked { one.resume(with: result) }
    }
}

/// 通知从这里进来。点通知打开应用时，系统在界面出来之前就把那一下交过来，所以 `model` 由它拿着。
final class AppDelegate: NSObject, UIApplicationDelegate, @preconcurrency UNUserNotificationCenterDelegate {
    let model = AppModel()

    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        ApplePhone.shared.changed = { [model] in model.notifier.refresh() }
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) { ApplePhone.shared.arrived(token) }
    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) { ApplePhone.shared.failed(error) }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) {
        let note = PushNote(notification.request.content.userInfo)
        done(PushNote.rings(note, receiving: model.notifier.isWanted, watching: model.watching) ? [.banner, .list, .sound] : [])
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void) {
        if response.actionIdentifier == UNNotificationDefaultActionIdentifier, let note = PushNote(response.notification.request.content.userInfo) { model.open(note) }
        done()
    }
}
