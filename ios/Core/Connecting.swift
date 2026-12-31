import Foundation

/// 现在连着哪里。
struct Account: Codable, Equatable, Sendable {
    var url: String
    /// 配对得到的凭证、访问密钥，或者个人 key；不要凭证的地方是空串。
    var credential: String
    var viaHub: Bool
    /// 这把 key 是谁的；自用的电脑只有机主一个，不分。
    var user: String?

    /// 还是那个地方、那个人。换了一把 key 不算换人。
    func isSame(_ other: Account?) -> Bool { url == other?.url && user == other?.user }
}

/// 连上一台 Navi 的那几步：找到它 → 看它怎么认人 → 拿到凭证。界面只画走到哪一步。
///
/// **先不带 key 问清这个地址是什么，再决定 key 能不能发**：key 发出去就收不回来，所以填 key 的那一格是问清之后才出现的，
/// 公网明文的 Hub 走不到那一步。
struct Connecting: Sendable {
    /// 要填哪一种 key：Hub 上的、多人模式那台上的，还是自用那台的访问密钥。
    enum Ask: Sendable { case hub, user, access }

    enum Step: Equatable, Sendable {
        case connected(Account)
        case key(url: String, ask: Ask)
        case pair(url: String, ticket: PairTicket)
    }

    enum Claim: Equatable, Sendable { case pending, denied, gone, approved(String) }

    var transport: Transport = Client.live
    /// 局域网地址头一次访问时，iOS 弹「允许访问本地网络」，点之前的请求一律当场失败：给人点一下的时间。
    var patience: Duration = .seconds(8)
    var retryEvery: Duration = .seconds(1)
    /// 机主靠它认出「就是我手上这台」。
    var deviceName = "iPhone · Navi app"

    /// 填了地址（或者扫到了码）。`saved` 是眼下存着的那条：还是它、凭证也还认，就不重新配对。
    func knock(_ address: Address, saved: Account?) async throws -> Step {
        let (url, state) = try await find(address.urls)
        if state.isHub, let problem = url.hubProblem { throw Said(problem) }
        if state.needsSetup { throw Said("这台 Navi 还没设置好，先在电脑上打开它走完首次设置") }
        let ask: Ask = state.isHub ? .hub : state.isMulti ? .user : .access
        if ask == .access, !state.needsAccessKey { return .connected(Account(url: url, credential: "", viaHub: false)) }
        if let saved, !saved.credential.isEmpty, saved.url == url {
            let known = try await self.state(url, saved.credential)
            if accepts(known, ask) { return .connected(Account(url: url, credential: saved.credential, viaHub: state.isHub, user: known.user?.id)) }
        }
        if ask != .access { return .key(url: url, ask: ask) }
        // 码用过了或过期了：退回到递申请，在电脑上点一下一样进得来。
        if let code = address.pairCode, let token = try? await redeem(url, code) {
            return .connected(Account(url: url, credential: token, viaHub: false))
        }
        return .pair(url: url, ticket: try await probe(url, "/auth/pair", ["name": deviceName]))
    }

    /// 填了 key。
    func submit(key: String, to url: String, ask: Ask) async throws -> Step {
        if ask == .hub, let problem = url.hubProblem { throw Said(problem) }
        guard let state = try? await state(url, key) else { throw Said(url.unreachableText) }
        guard accepts(state, ask) else {
            let wrong = switch ask {
            case .hub: "这把 key 不对，可能已被重置或停用，找 Hub 的管理员重发"
            case .user: "这把 key 不对，可能已被重置或停用，找管理员重发"
            case .access: "访问密钥不对，可能已被重新生成"
            }
            throw Said(wrong)
        }
        return .connected(Account(url: url, credential: key, viaHub: state.isHub, user: state.user?.id))
    }

    /// 电脑那边点头了没有。问不到（断网、那边正在重启）当作还在等。
    func claim(_ url: String, _ ticket: PairTicket) async -> Claim {
        guard let claim: PairClaim = try? await probe(url, "/auth/pair/claim", ["id": ticket.id, "secret": ticket.secret]) else { return .pending }
        switch claim.status {
        case "approved": return claim.token.map { .approved($0) } ?? .gone
        case "pending": return .pending
        case "denied": return .denied
        default: return .gone
        }
    }

    private func redeem(_ url: String, _ code: String) async throws -> String {
        let got: PairToken = try await probe(url, "/auth/pair/redeem", ["code": code, "name": deviceName])
        return got.token
    }

    private func probe<T: Decodable>(_ url: String, _ path: String, _ body: [String: String]) async throws -> T {
        let client = Client(base: url, transport: transport)
        return try await client.json(client.request("POST", path, body: body, timeout: Client.probeTimeout))
    }

    private func state(_ url: String, _ key: String) async throws -> AuthState {
        let client = Client(base: url, credential: key, transport: transport)
        let state: AuthState = try await client.json(client.request("GET", "/auth/state", timeout: Client.probeTimeout))
        guard state.mode == "single" || state.isMulti else { throw NotNavi() }
        return state
    }

    /// 带着 key 问回来的状态，算不算它认了这把 key。
    private func accepts(_ state: AuthState, _ ask: Ask) -> Bool {
        ask == .access ? !state.isMulti && !state.needsAccessKey : state.isMulti && state.user != nil && (ask != .hub || state.isHub)
    }

    private enum Found: Sendable { case navi(String, AuthState), other, silent }

    /// 几个地址一起试，谁先答得像 Navi 就是谁。
    private func find(_ urls: [String]) async throws -> (String, AuthState) {
        let clock = ContinuousClock()
        let until = clock.now + (urls.contains { Host.isLan($0.urlHost) } ? patience : .zero)
        while true {
            let found = await withTaskGroup(of: Found.self) { group -> Found in
                for url in urls {
                    group.addTask {
                        do { return .navi(url, try await state(url, "")) } catch is URLError { return .silent } catch { return .other }
                    }
                }
                var best = Found.silent
                for await one in group {
                    if case .navi = one { group.cancelAll(); return one }
                    if case .other = one { best = one }
                }
                return best
            }
            switch found {
            case .navi(let url, let state): return (url, state)
            case .other: throw Said("这个地址上跑着的不是 Navi，检查一下地址和端口")
            case .silent:
                if clock.now >= until { throw Said(urls.last!.unreachableText) }
                try await Task.sleep(for: retryEvery)
            }
        }
    }
}
