import CryptoKit
import Foundation
import Security

/// 封着的通知内容：自己的 Hub 拿这部手机的公钥封好（server/src/hub/push/seal.ts，docs/hub.md 17.5），中转和苹果都看不到。
/// 应用和通知扩展（Push/）各编一份，规则只有这一处。
struct PushContent: Decodable, Equatable, Sendable {
    var title: String
    var subtitle: String?
    var body: String
    /// 通知中心里归成一组的。
    var thread: String
    var taskId: String?
    var projectId: String?
    var kind: String?
    var machine: String?

    /// 解不开（不是封给这部手机的、改过的、读不懂的）回 nil。
    init?(sealed: String, key: Curve25519.KeyAgreement.PrivateKey) {
        let keySize = 32
        guard let data = Data(base64Encoded: sealed), data.count > keySize,
              var opening = try? HPKE.Recipient(privateKey: key, ciphersuite: .Curve25519_SHA256_ChachaPoly, info: Data("navi-push-v1".utf8), encapsulatedKey: data.prefix(keySize)),
              let plain = try? opening.open(data.dropFirst(keySize)), let content = try? JSONDecoder().decode(Self.self, from: plain) else { return nil }
        self = content
    }

    /// 点开通知时应用拿来认是哪条任务（Core/PushNote.swift）。
    var userInfo: [String: String] { ["taskId": taskId, "projectId": projectId, "kind": kind, "machine": machine].compactMapValues { $0 } }
}

/// 这部手机的那把私钥，放在应用和通知扩展共用的一格钥匙串里：不跟着备份走，锁着屏也读得到。
enum SealKey {
    private static var query: [CFString: Any] {
        [kSecClass: kSecClassGenericPassword, kSecAttrService: "dev.navi.mobile.push", kSecAttrAccount: "seal", kSecAttrAccessGroup: Bundle.main.object(forInfoDictionaryKey: "NaviPushGroup") as? String ?? ""]
    }

    static func load() -> Curve25519.KeyAgreement.PrivateKey? {
        var found: CFTypeRef?
        guard SecItemCopyMatching(query.merging([kSecReturnData: true]) { $1 } as CFDictionary, &found) == errSecSuccess, let data = found as? Data else { return nil }
        return try? Curve25519.KeyAgreement.PrivateKey(rawRepresentation: data)
    }

    /// 没有就现做一把。存不进去回 nil：扩展读不到的话，封给它的都解不开。
    static func ready() -> Curve25519.KeyAgreement.PrivateKey? {
        if let key = load() { return key }
        clear()
        let key = Curve25519.KeyAgreement.PrivateKey()
        let row = query.merging([kSecValueData: key.rawRepresentation, kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]) { $1 }
        return SecItemAdd(row as CFDictionary, nil) == errSecSuccess ? key : nil
    }

    static func clear() { SecItemDelete(query as CFDictionary) }
}
