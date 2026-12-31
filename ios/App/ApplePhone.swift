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

    /// 应用开着时到的验证码。
    private var codes: [String: String] = [:]
    /// 第几次叫停：叫停过了，还在等的验证码就不等了。
    private var stops = 0

    private var center: UNUserNotificationCenter { .current() }

    var name: String { UIDevice.current.name }

    var topic: String { Bundle.main.bundleIdentifier ?? "" }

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

    func sealKey() throws -> String {
        guard let key = SealKey.ready() else { throw Said("没能在这台手机上存下解通知用的密钥") }
        return key.publicKey.rawRepresentation.base64EncodedString()
    }

    /// 通知可能比中转的答复先到；等的时候切走了的话，它进了通知中心，回来从那里取。
    func code(for challenge: String) async throws -> String {
        defer { codes = [:] }
        let before = stops
        for _ in 0..<60 {
            guard before == stops else { throw CancellationError() }
            for old in await center.deliveredNotifications() where took(old.request.content.userInfo) { center.removeDeliveredNotifications(withIdentifiers: [old.request.identifier]) }
            if let code = codes[challenge] { return code }
            try await Task.sleep(for: .milliseconds(500))
        }
        throw Said("没收到苹果送来的验证通知，检查一下网络")
    }

    /// 是中转发来的验证码就收下，不给人看。
    fileprivate func took(_ content: [AnyHashable: Any]) -> Bool {
        guard let relay = content["relay"] as? [String: Any], let challenge = relay["challenge"] as? String, let code = relay["code"] as? String else { return false }
        codes[challenge] = code
        return true
    }

    func silence() {
        UIApplication.shared.unregisterForRemoteNotifications()
        last = nil
        stops += 1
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
        let content = notification.request.content.userInfo
        if ApplePhone.shared.took(content) { return done([]) }
        let note = PushNote(content)
        done(PushNote.rings(note, receiving: model.notifier.isWanted, watching: model.watching) ? [.banner, .list, .sound] : [])
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void) {
        if !ApplePhone.shared.took(response.notification.request.content.userInfo), response.actionIdentifier == UNNotificationDefaultActionIdentifier, let note = PushNote(response.notification.request.content.userInfo) { model.open(note) }
        done()
    }
}
