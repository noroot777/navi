import Foundation

struct HTTPReply: Sendable {
    var status: Int
    var data: Data
    /// 电脑把这一条的答复记在账上了：带着同一个请求号再问，还是它。
    var recorded = false
    /// 答的是 JSON，不是纯文字。
    var json = true
}

/// 把请求送出去的那一下。测试里换成假的一端。
typealias Transport = @Sendable (URLRequest) async throws -> HTTPReply

/// 消息直接给人看的错。
struct Said: LocalizedError, Equatable {
    var text: String
    init(_ text: String) { self.text = text }
    var errorDescription: String? { text }
}

/// 后端回了非 2xx。消息优先取服务端写好的那句 `error`。
struct APIError: LocalizedError {
    var status: Int
    var message: String
    /// 给程序认的那一种，多半没有。
    var code: String?
    /// 电脑给的定论，再问也不会变。
    var settled: Bool
    /// 电脑办到一半重启了，它自己也说不准办成没有。
    var interrupted: Bool
    var errorDescription: String? { message }

    init(status: Int, data: Data, recorded: Bool = false) {
        struct Body: Decodable { var error: String?; var outcome: String?; var code: String? }
        self.status = status
        settled = recorded || (400..<500).contains(status)
        let body = try? JSONDecoder().decode(Body.self, from: data)
        interrupted = body?.outcome == "unknown"
        code = body?.code
        let said = body?.error ?? ""
        message = said.isEmpty ? "\(status) \(String(decoding: data.prefix(300), as: UTF8.self))" : said
    }
}

/// 经 Hub 时电脑不在线。
struct HubOfflineError: LocalizedError {
    var body: HubOffline
    var errorDescription: String? { body.text(name: nil) }
}

/// Hub 说这个请求落不到哪一台：解绑了，或者名下有好几台而没说是哪台。
struct HubMachineError: LocalizedError {
    var unknown: Bool
    var errorDescription: String? { unknown ? "这台电脑已经从你的账号解绑，换一台再继续" : "先选一台电脑再继续" }
}

/// 读不懂的应答：那里跑着别的东西。
struct NotNavi: LocalizedError { var errorDescription: String? { "答复看不懂" } }

/// 发到一个地址上的请求。换连接就换一个新的，旧的那个还在途也只影响它自己那一边。
struct Client: Sendable {
    var base: String
    var credential = ""
    /// 经 Hub 看的是哪一台；每一条都带上（docs/hub.md 6.5）。
    var machineId: String?
    var transport: Transport = Client.live
    var uploading: Uploading = Client.liveUpload

    /// 关掉 Tailscale 之后连接会一直挂着，不设就要一分钟才说得出「连不上」。
    static let probeTimeout: TimeInterval = 6
    static let readTimeout: TimeInterval = 12
    /// 写的那几条（跑、归档、删）可能真要这么久，掐断了反而不知道做没做成。
    static let writeTimeout: TimeInterval = 300

    /// 凭证只走 Authorization 头，不留 cookie：留着它，断开以后也还进得去。
    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieAcceptPolicy = .never
        config.httpShouldSetCookies = false
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        return URLSession(configuration: config)
    }()

    static let live: Transport = { try reply(try await session.data(for: $0)) }
    static let liveUpload: Uploading = { try reply(try await session.upload(for: $0, fromFile: $1, delegate: UploadProgress($2))) }

    private static func reply(_ answer: (data: Data, response: URLResponse)) throws -> HTTPReply {
        guard let http = answer.response as? HTTPURLResponse else { throw NotNavi() }
        return HTTPReply(status: http.statusCode, data: answer.data, recorded: http.value(forHTTPHeaderField: "x-navi-request-receipt") != nil, json: http.mimeType == "application/json")
    }

    func request(_ method: String = "GET", _ path: String, query: [String: String?] = [:], body: (some Encodable)? = nil as Bool?, timeout: TimeInterval? = nil) throws -> URLRequest {
        guard var parts = URLComponents(string: "\(base)/api\(path)") else { throw URLError(.badURL) }
        var items = query.sorted { $0.key < $1.key }.compactMap { name, value in value.map { URLQueryItem(name: name, value: $0) } }
        if let machineId { items.append(URLQueryItem(name: "machine", value: machineId)) }
        if !items.isEmpty {
            parts.queryItems = items
            // 服务端按表单规则解查询串，光秃秃的加号会读成空格。
            parts.percentEncodedQuery = parts.percentEncodedQuery?.replacing("+", with: "%2B")
        }
        guard let url = parts.url else { throw URLError(.badURL) }
        var request = URLRequest(url: url, timeoutInterval: timeout ?? (method == "GET" ? Self.readTimeout : Self.writeTimeout))
        request.httpMethod = method
        if !credential.isEmpty { request.setValue("Bearer \(credential)", forHTTPHeaderField: "authorization") }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "content-type")
            request.httpBody = try JSONEncoder().encode(body)
        }
        return request
    }

    func data(_ request: URLRequest) async throws -> Data { try await answer(request).data }

    /// 办成了的那个答复。
    func answer(_ request: URLRequest) async throws -> HTTPReply {
        let reply = try await transport(request)
        _ = try accept(reply)
        return reply
    }

    func accept(_ reply: HTTPReply) throws -> Data {
        if (200..<300).contains(reply.status) { return reply.data }
        if reply.status == 503, let offline = try? JSONDecoder().decode(HubOffline.self, from: reply.data), offline.hubOffline {
            throw HubOfflineError(body: offline)
        }
        struct Pick: Decodable { var hubMachine: String }
        if reply.status == 409, let pick = try? JSONDecoder().decode(Pick.self, from: reply.data) {
            throw HubMachineError(unknown: pick.hubMachine == "unknown")
        }
        throw APIError(status: reply.status, data: reply.data, recorded: reply.recorded)
    }

    func json<T: Decodable>(_ request: URLRequest, as type: T.Type = T.self) async throws -> T {
        let data = try await data(request)
        do { return try JSONDecoder().decode(T.self, from: data) } catch { throw NotNavi() }
    }
}

extension Error {
    /// 给人看的那一句。
    var said: String {
        if let url = self as? URLError {
            return url.code == .timedOut ? "等太久没有应答" : "网络不通"
        }
        return localizedDescription
    }

    /// 送到没有说不准：断在路上，或者 Hub 没等到那台电脑的回音。
    var unsure: Bool { self is URLError || [502, 504].contains((self as? APIError)?.status) }
}
