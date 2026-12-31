import Foundation
import Security

/// 存在这台手机钥匙串里的几样，不跟着备份和 iCloud 走。
enum Vault {
    /// 地址和凭证。
    static let connection = Slot<Account>(name: "connection")
    /// 通知登记在哪台 Hub 上。跟着凭证放：备份搬到新手机上，不会去顶掉旧手机的登记。
    static let push = Slot<PushRecord>(name: "push")
    /// 不要了、还没跟中转说成的登记。换连接、断开、重装都留着：没有它就再也作废不了。
    static let debts = Slot<[RelayDebt]>(name: "push-debts")

    static func clear() {
        connection.clear()
        push.clear()
        SealKey.clear()
    }

    struct Slot<Value: Codable>: Sendable {
        let name: String

        private var query: [CFString: Any] {
            [kSecClass: kSecClassGenericPassword, kSecAttrService: "dev.navi.mobile", kSecAttrAccount: name]
        }

        func load() -> Value? {
            var found: CFTypeRef?
            let ask = query.merging([kSecReturnData: true]) { $1 }
            guard SecItemCopyMatching(ask as CFDictionary, &found) == errSecSuccess, let data = found as? Data else { return nil }
            return try? JSONDecoder().decode(Value.self, from: data)
        }

        @discardableResult
        func save(_ value: Value) -> Bool {
            clear()
            guard let data = try? JSONEncoder().encode(value) else { return false }
            let row = query.merging([kSecValueData: data, kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]) { $1 }
            return SecItemAdd(row as CFDictionary, nil) == errSecSuccess
        }

        func keep(_ value: Value?) {
            if let value { save(value) } else { clear() }
        }

        func clear() { SecItemDelete(query as CFDictionary) }
    }
}
