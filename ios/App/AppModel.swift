import Foundation
import Observation
import Security

enum Route: Hashable {
    case task(String), subtasks(String), batches, settings, connect
}

@MainActor @Observable
final class AppModel {
    private(set) var connection: Connection?
    var path: [Route] = []
    var notice: Notice?

    @ObservationIgnored private let shelf: Shelf
    @ObservationIgnored private let settings = UserDefaults.standard
    private static let machineKey = "machine", projectsKey = "projects", installedKey = "installed"

    init() {
        shelf = Shelf(projects: settings.dictionary(forKey: Self.projectsKey) as? [String: String] ?? [:], keep: { [settings] in settings.set($0, forKey: Self.projectsKey) })
        // 删掉应用，钥匙串里的东西还在：新装的不接着用上次安装留下的凭证。
        if !settings.bool(forKey: Self.installedKey) {
            Vault.clear()
            settings.set(true, forKey: Self.installedKey)
        }
        ReviewRounds.forgetShots()
        if let account = Vault.load() { open(account) }
    }

    private func open(_ account: Account) {
        let remembered = settings.data(forKey: Self.machineKey).flatMap { try? JSONDecoder().decode(MachineRef.self, from: $0) }
        connection = Connection(account: account, avatars: AvatarAlbum(account: account, draw: AvatarPainter.draw), remembered: remembered, shelf: shelf, remember: { [settings] machine in
            settings.set(try? JSONEncoder().encode(machine), forKey: Self.machineKey)
        })
    }

    /// 连上了。存不进手机也照常用，只是下次要重连。
    func connect(_ account: Account) {
        if connection?.account.url != account.url { forget() }
        // 同一个网址也可能换了账号。
        connection?.avatars.close()
        if connection?.account != account { AvatarAlbum.clear() }
        if !Vault.save(account) { notice = Notice("已经连上，但没能存进手机", "这次照常用，下次打开要重新连接。") }
        open(account)
        path = []
    }

    /// 换了个地方，上回看到哪儿就不作数了。
    private func forget() {
        settings.removeObject(forKey: Self.machineKey)
        shelf.projects = [:]
        ReviewRounds.forgetShots()
    }

    /// 断开。先从电脑的设备名册里退出，退不成（连不上）也不耽误断开。
    func disconnect() async {
        if let connection, !connection.account.viaHub, !connection.account.credential.isEmpty, let api = connection.desk?.api {
            await withTaskGroup(of: Void.self) { group in
                group.addTask { try? await api.leave() }
                group.addTask { try? await Task.sleep(for: .seconds(3)) }
                await group.next()
                group.cancelAll()
            }
        }
        Vault.clear()
        forget()
        connection?.avatars.close()
        AvatarAlbum.clear()
        shelf.forgetDrafts()
        connection = nil
        path = []
    }
}

/// 地址和凭证，存在这台手机的钥匙串里，不跟着备份和 iCloud 走。
private enum Vault {
    private static var query: [CFString: Any] {
        [kSecClass: kSecClassGenericPassword, kSecAttrService: "dev.navi.mobile", kSecAttrAccount: "connection"]
    }

    static func load() -> Account? {
        var found: CFTypeRef?
        let ask = query.merging([kSecReturnData: true]) { $1 }
        guard SecItemCopyMatching(ask as CFDictionary, &found) == errSecSuccess, let data = found as? Data else { return nil }
        return try? JSONDecoder().decode(Account.self, from: data)
    }

    static func save(_ account: Account) -> Bool {
        clear()
        guard let data = try? JSONEncoder().encode(account) else { return false }
        let row = query.merging([kSecValueData: data, kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]) { $1 }
        return SecItemAdd(row as CFDictionary, nil) == errSecSuccess
    }

    static func clear() { SecItemDelete(query as CFDictionary) }
}
