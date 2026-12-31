import Foundation

/// 一条系统通知指着的：哪台电脑上的哪条任务。内容由 Hub 拼（server/src/hub/push/payload.ts，docs/hub.md 17.5）。
struct PushNote: Hashable, Sendable {
    var taskId: String
    var machineId: String

    init(taskId: String, machineId: String) { self.taskId = taskId; self.machineId = machineId }

    /// 测试通知不带任务，回 nil：点了只是打开应用。
    init?(_ content: [AnyHashable: Any]) {
        guard let task = content["taskId"] as? String, !task.isEmpty, let machine = content["machine"] as? String, !machine.isEmpty else { return nil }
        self.init(taskId: task, machineId: machine)
    }

    /// 应用开着时来了一条，弹不弹。正看着那条任务的不弹；通知已经关掉了、苹果那边还在路上的也不弹。
    static func rings(_ note: PushNote?, receiving: Bool, watching: PushNote?) -> Bool {
        receiving && (note == nil || note != watching)
    }
}

/// 装的是哪一种包：两种包的推送令牌不通用，登记时要报对。
enum PushEnvironment: String, Codable, Sendable {
    case development, production

    /// 从包里那份描述文件（`embedded.mobileprovision`，一段签过名的数据，中间夹着一份 plist）认。不按 Debug / Release 认：
    /// Release 也能从 Xcode 直接装到手机上。App Store 发下来的包里没有这份文件。
    init(profile: Data?) {
        struct Profile: Decodable {
            struct Entitlements: Decodable {
                var environment: String?
                enum CodingKeys: String, CodingKey { case environment = "aps-environment" }
            }
            var Entitlements: Entitlements
        }
        guard let profile, let start = profile.range(of: Data("<?xml".utf8)), let end = profile.range(of: Data("</plist>".utf8), in: start.lowerBound..<profile.endIndex),
              let found = try? PropertyListDecoder().decode(Profile.self, from: profile[start.lowerBound..<end.upperBound]) else { self = .production; return }
        self = found.Entitlements.environment.flatMap(Self.init(rawValue:)) ?? .production
    }
}

/// 手机在 Hub 上登记用的几份形状（shared/src/hub-push.ts）。
struct PushDevice: Decodable, Sendable { var id: String }

struct PushStatus: Decodable, Sendable {
    var ready: Bool
    var reason: String?
    var devices: [PushDevice]
}

struct PushRegistration: Encodable, Sendable {
    var token: String
    var environment: PushEnvironment
    var name: String
    /// 上一次登记拿到的号：系统换了令牌时就地换掉，不多出一份。
    var replaces: String?
}
