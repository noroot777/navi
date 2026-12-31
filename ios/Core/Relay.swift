import Foundation

/// 推送中转（shared/src/push-relay.ts，docs/hub.md 17.6）：自己的 Hub 没有苹果的密钥，就由它发。用哪个中转是 Hub 说的，应用里不写地址。
/// 苹果的令牌只登记在这里，自己的 Hub 拿到的是一份只有它用得了、能单独作废的凭证。
struct PushRelay: Decodable, Equatable, Sendable {
    var url: String
    /// 自己那台 Hub 的公钥：凭证只给它用。
    var hub: String
}

/// 登记换来的。`grant` 交给自己的 Hub，`secret` 只留在手机上，续和作废都凭它。
struct RelayPass: Codable, Equatable, Sendable {
    var url: String
    var hub: String
    var grant: String
    var secret: String
    /// 上次登记或续的时候；nil = 说不准还算不算数，得去问一声。
    var renewed: Date?
}

/// 不要了、还没跟中转说成的一份。
struct RelayDebt: Codable, Equatable, Sendable {
    var pass: RelayPass
    var since: Date
}

struct Relay: Sendable {
    private let base: URL
    private let transport: Transport

    /// 只认 https。
    init(_ url: String, transport: @escaping Transport) throws {
        guard let base = URL(string: url), base.scheme == "https", base.host() != nil else { throw Said("Hub 给的推送中转地址不对，没有打开。请管理员检查") }
        self.base = base
        self.transport = transport
    }

    struct Registration: Encodable, Sendable {
        var token: String
        var environment: PushEnvironment
        var topic: String
        var hub: String
        var grant: String?
        var secret: String?
    }
    /// 续上了回 `grant`；头一回登记回 `challenge`，验证码随一条通知送来。
    struct Answer: Decodable, Sendable { var grant: String?; var challenge: String? }
    struct Grant: Decodable, Sendable { var grant: String; var secret: String }

    private struct Refusal: Decodable { var error: String; var code: String }

    func register(_ phone: Registration) async throws -> Answer { try await post("v1/phones", phone) }
    func confirm(_ challenge: String, code: String) async throws -> Grant { try await post("v1/phones/confirm", ["challenge": challenge, "code": code]) }
    func revoke(_ pass: RelayPass) async throws {
        struct Done: Decodable {}
        let _: Done = try await post("v1/phones/revoke", ["grant": pass.grant, "secret": pass.secret])
    }

    /// 没成的一律说成一句人话：这里的 404、401 和 Hub 的不是一个意思，不能混着认。
    private func post<T: Decodable>(_ path: String, _ body: some Encodable) async throws -> T {
        var request = URLRequest(url: base.appending(path: path), timeoutInterval: Client.readTimeout)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONEncoder().encode(body)
        let reply: HTTPReply
        do { reply = try await transport(request) } catch is CancellationError { throw CancellationError() } catch { throw Said("暂时连不上推送中转：\(error.said)") }
        if let refusal = try? JSONDecoder().decode(Refusal.self, from: reply.data) { throw Said(refusal.error) }
        if (502...504).contains(reply.status) { throw Said("暂时连不上推送中转") }
        guard reply.status == 200, let answer = try? JSONDecoder().decode(T.self, from: reply.data) else { throw Said("推送中转的答复看不懂") }
        return answer
    }
}
