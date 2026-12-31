import Foundation
import Testing
@testable import NaviCore

/// 假的手机系统。
@MainActor final class FakePhone: PushPhone {
    var name = "iPhone", environment = PushEnvironment.development
    var allowed = PushPermission.undecided, answer = PushPermission.allowed
    var tokens = "aa", key = "pk", topic = "dev.navi.mobile"
    /// 中转把验证码发到这里来。
    var mail: (@Sendable (String) async -> String?)?
    var noToken = false
    /// 苹果那边一直不回。
    var stuck = false
    private var waiting: CheckedContinuation<Void, any Error>?
    private(set) var asked = 0, listening = false, swept = 0

    func permission() async -> PushPermission { allowed }
    func ask() async { asked += 1; allowed = answer }
    func token() async throws -> String {
        if noToken { throw Said("没拿到苹果的推送令牌") }
        listening = true
        if stuck { try await withCheckedThrowingContinuation { waiting = $0 } }
        return tokens
    }
    func sealKey() throws -> String { key }
    func code(for challenge: String) async throws -> String {
        guard let code = await mail?(challenge) else { throw Said("没收到苹果送来的验证通知") }
        return code
    }
    func waited() async { while waiting == nil { await Task.yield() } }
    func silence() { listening = false; waiting?.resume(throwing: CancellationError()); waiting = nil }
    func sweep() { swept += 1 }
}

/// 假的 Hub 上登记手机的那几条接口，规矩照 server/src/hub/push/store.ts。
actor PushHub {
    struct Row: Equatable { var id: String; var token: String; var user: String; var environment: String; var grant: String?; var sealKey = "pk" }
    /// 经哪个中转发；nil = 直接发。`old`：还没有中转这回事的老 Hub。
    var relay: String?, publicKey = "hub-key", detail: String?, old = false
    var rows: [Row] = []
    /// 放弃过的凭证，不再收。
    var released: Set<String> = []
    var reason: String?
    var status = 200, down = false
    var keys = ["k1": "me", "k2": "me", "other": "you"]
    private(set) var seen: [String] = []
    private var next = 0
    private var gate: CheckedContinuation<Void, Never>?
    private var holding: String?

    func set(_ change: @Sendable (isolated PushHub) -> Void) { change(self) }
    func forget() { seen = [] }
    /// 这一种请求办完了先扣着应答。
    func hold(_ method: String) { holding = method }
    func held() async { while gate == nil { await Task.yield() } }
    func release() { holding = nil; gate?.resume(); gate = nil }

    func answer(_ request: URLRequest) async throws -> HTTPReply {
        let method = request.httpMethod!, path = request.url!.path()
        #expect(request.url!.query() == nil, "Hub 自己的事，不带哪台电脑")
        seen.append("\(method) \(path.replacing("/api/hub/push", with: ""))")
        if down { throw URLError(.cannotConnectToHost) }
        let reply = reply(method, path, request)
        if holding == method { await withCheckedContinuation { gate = $0 } }
        return reply
    }

    func drop(_ gone: (Row) -> Bool) {
        released.formUnion(rows.filter(gone).compactMap(\.grant))
        rows.removeAll(where: gone)
    }

    private func reply(_ method: String, _ path: String, _ request: URLRequest) -> HTTPReply {
        func make(_ status: Int, _ text: String) -> HTTPReply { HTTPReply(status: status, data: Data(text.utf8)) }
        if status != 200 { return make(status, "{}") }
        guard let user = keys[request.value(forHTTPHeaderField: "authorization")!.replacing("Bearer ", with: "")] else { return make(401, "{}") }
        let mine = rows.filter { $0.user == user }
        switch method {
        case "GET":
            func quote(_ text: String?) -> String { text.map { "\"\($0)\"" } ?? "null" }
            let more = old ? "" : #""detail":\#(quote(detail)),"relay":\#(relay.map { #"{"url":"\#($0)","hub":"\#(publicKey)"}"# } ?? "null"),"#
            return make(200, #"{"ready":\#(reason == nil),"reason":\#(quote(reason)),\#(more)"devices":[\#(mine.map { #"{"id":"\#($0.id)"}"# }.joined(separator: ","))]}"#)
        case "DELETE":
            drop { $0.user == user && $0.id == request.url!.lastPathComponent }
            return make(200, #"{"ok":true}"#)
        default:
            struct Body: Decodable { struct Via: Decodable { var url: String; var grant: String }; var token: String?; var relay: Via?; var environment: String; var replaces: String?; var sealKey: String; var topic: String }
            let body = try! JSONDecoder().decode(Body.self, from: request.httpBody!)
            #expect(body.topic == "dev.navi.mobile" && (body.token == nil) != (body.relay == nil), "两样只给一样")
            if body.relay?.url != relay { return make(409, #"{"error":"这台 Hub 的通知设置刚刚变了，再试一次"}"#) }
            if let grant = body.relay?.grant, released.contains(grant) { return make(409, #"{"error":"这份登记已经作废，再试一次","code":"grant_released"}"#) }
            let address = body.token ?? body.relay!.grant
            let keep = mine.first { $0.id == body.replaces } ?? mine.first { $0.token == address }
            if keep == nil { next += 1 }
            let row = Row(id: keep?.id ?? "d\(next)", token: address, user: user, environment: body.environment, grant: body.relay?.grant, sealKey: body.sealKey)
            drop { $0.id == row.id || $0.token == row.token }
            if let grant = row.grant { released.remove(grant) }
            rows.append(row)
            return make(200, #"{"id":"\#(row.id)","name":"iPhone","environment":"development","registeredAt":""}"#)
        }
    }
}

/// 假的中转，规矩照 server/src/hub/relay/phones.ts。
actor FakeRelay {
    struct Row: Equatable { var grant: String; var secret: String; var token: String; var hub: String; var host: String }
    var rows: [Row] = []
    var down = false, refuse: String?, mute = false
    private(set) var seen: [String] = []
    private var asked: [String: (code: String, token: String, hub: String, host: String)] = [:]
    private var next = 0

    func set(_ change: @Sendable (isolated FakeRelay) -> Void) { change(self) }
    func forget() { seen = [] }
    func code(_ challenge: String) -> String? { mute ? nil : asked[challenge]?.code }

    func answer(_ request: URLRequest) throws -> HTTPReply {
        let path = request.url!.path(), host = request.url!.host()!
        #expect(request.url!.scheme == "https" && request.httpMethod == "POST" && request.value(forHTTPHeaderField: "authorization") == nil, "个人 key 不给中转")
        seen.append(path.replacing("/v1/phones", with: ""))
        if down { throw URLError(.cannotConnectToHost) }
        func make(_ status: Int, _ text: String) -> HTTPReply { HTTPReply(status: status, data: Data(text.utf8)) }
        if let refuse { return make(403, #"{"error":"\#(refuse)","code":"banned"}"#) }
        let body = try! JSONDecoder().decode([String: String].self, from: request.httpBody!)
        next += 1
        switch path {
        case "/v1/phones/revoke":
            rows.removeAll { $0.grant == body["grant"] && $0.secret == body["secret"] }
            return make(200, #"{"ok":true}"#)
        case "/v1/phones/confirm":
            guard let one = asked.removeValue(forKey: body["challenge"]!), one.code == body["code"] else { return make(410, #"{"error":"验证码过期了，再试一次","code":"gone"}"#) }
            rows.removeAll { $0.token == one.token && $0.host == one.host }
            rows.append(Row(grant: "g\(next)", secret: "s\(next)", token: one.token, hub: one.hub, host: one.host))
            return make(200, #"{"grant":"g\#(next)","secret":"s\#(next)"}"#)
        default:
            if let mine = rows.first(where: { $0.grant == body["grant"] && $0.secret == body["secret"] && $0.token == body["token"] && $0.hub == body["hub"] }) { return make(200, #"{"grant":"\#(mine.grant)"}"#) }
            asked["c\(next)"] = ("code\(next)", body["token"]!, body["hub"]!, host)
            return make(200, #"{"challenge":"c\#(next)"}"#)
        }
    }
}
