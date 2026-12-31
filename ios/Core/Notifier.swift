import Foundation
import Observation

/// 系统准不准这个应用弹通知。`undecided` = 还没问过，这时去问才会弹那个框。
enum PushPermission: Sendable { case undecided, denied, allowed }

/// 手机系统那一侧。测试里换成假的。
@MainActor
protocol PushPhone: AnyObject {
    var name: String { get }
    var environment: PushEnvironment { get }
    func permission() async -> PushPermission
    /// 弹系统那个框，等人点完。
    func ask() async
    /// 应用的 bundle id。
    var topic: String { get }
    /// 开始接收，回苹果给的令牌。
    func token() async throws -> String
    /// 封通知内容用的公钥（Shared/Seal.swift）。
    func sealKey() throws -> String
    /// 中转发来一条带验证码的通知，等它到。
    func code(for challenge: String) async throws -> String
    /// 不再接收。Hub 那边来不及注销也不会再弹。
    func silence()
    /// 清掉通知中心里的。
    func sweep()
}

/// 记在手机上的：在哪台 Hub 上、想不想要、登记成了哪一份。
struct PushRecord: Codable, Equatable, Sendable {
    var hub: String
    var wanted: Bool
    /// Hub 给的登记号。关掉以后还在，说明没注销成，下次打开接着注销。
    var deviceId: String?
    /// 登记着的那个令牌；nil = 得重新登记。
    var token: String?
    /// 登记时给的公钥。
    var sealKey: String?
    /// 经中转登记的话，在它那里的那一份。关掉以后还在，说明没作废成，下次打开接着办。
    var relay: RelayPass?
}

/// 手机通知：在 Hub 上登记这部手机。一次登记管这个账号名下所有电脑；直连电脑的没有这回事。Hub 经中转发的话，先到中转登记，把换来的
/// 凭证交给 Hub（Relay.swift）。
///
/// 人要不要（`isWanted`）和此刻收不收得到（`isOn`）是两回事：要了没成的一直记着、接着试，也随时能说不要了。
///
/// 要对外做的几步（问 Hub、登记、注销）按 Hub 各排一列，一个个来，每一步都照那一刻的 `record` 办，不照排进来时的。换了连接、换了 key
/// `visit` 就变了：还在途的那一步回来不写进新的连接，登记上了就当场退掉。
@MainActor @Observable
final class Notifier {
    enum HubSide: Equatable, Sendable { case ready, unconfigured, off, rejected, refused(String), tooOld }
    /// 没办成的原因；`then` 是人还等着的时候接的那一句。
    private struct Problem { var why: String; var then: String }

    private(set) var permission: PushPermission?
    private(set) var hub: HubSide?
    /// 刚才没办成的原因。
    private var problem: Problem?
    /// 正在打开。
    private(set) var opening = false
    private(set) var record: PushRecord? { didSet { if record != oldValue { keep(record) } } }

    @ObservationIgnored private var account: Account?
    /// Hub 说的此刻经哪个中转发；nil = 直接发。
    @ObservationIgnored private var via: PushRelay?
    /// 这次打开应用以后登记过了没有：每次打开都登记一回，个人 key 重置过、Hub 丢了登记都靠它补上。
    @ObservationIgnored private var fresh = false
    @ObservationIgnored private var asking = false
    @ObservationIgnored private var visit = 0
    /// 第几次拨开关：拨过下一次，前一次就不再管 `opening`。
    @ObservationIgnored private var tries = 0
    @ObservationIgnored private var lines: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private let phone: any PushPhone
    @ObservationIgnored private let transport: Transport
    @ObservationIgnored private let keep: (PushRecord?) -> Void
    /// 隔这么久去中转续一次：太久没动静的，中转会清掉。
    private static let renewEvery: TimeInterval = 7 * 24 * 60 * 60

    init(phone: any PushPhone, saved: PushRecord? = nil, transport: @escaping Transport = Client.live, keep: @escaping (PushRecord?) -> Void = { _ in }) {
        self.phone = phone
        self.transport = transport
        self.keep = keep
        record = saved
    }

    // MARK: 给界面看的

    /// 此刻收得到：系统准了，在 Hub 上登记着，Hub 也没说它发不出。
    var isOn: Bool { permission == .allowed && isWanted && record?.deviceId != nil && record?.token != nil && (hub ?? .ready) == .ready }

    /// 人要不要。正在重新登记的那一小会儿 `isOn` 是关的，那时到的照样该弹。
    var isWanted: Bool { record?.wanted == true }

    /// 要了，还收不到：开关是关的，另给一个「不再等待」。
    var isWaiting: Bool { isWanted && !isOn && !opening && permission != nil }

    /// 开关此刻拨不拨得动。开着、正在开的总是关得掉；开要 Hub 发得出、系统没拒绝过。
    var canTurn: Bool { opening || isOn || (hub == .ready && permission != .denied) }

    /// 开着却收不到、或者打不开的原因。
    var hint: String? {
        let place = "Hub 网页的「我的账号 → 手机通知」"
        let said: Problem? = switch hub {
        case .tooOld: Problem(why: "这台 Hub 的版本太旧，还发不了手机通知。请 Hub 的管理员升级", then: "升级后会自动恢复")
        case .unconfigured: Problem(why: "这台 Hub 上还没有推送密钥，现在收不到通知。请管理员升级 Hub，新版不用密钥", then: "升级后会自动恢复")
        case .off: Problem(why: "Hub 上关掉了手机通知。请管理员在 \(place)里打开", then: "打开后会自动恢复")
        case .refused(let why): Problem(why: "\(why)，现在收不到通知。请告诉 Hub 的管理员", then: "好了以后会自动恢复")
        case .rejected: Problem(why: "苹果不认 Hub 上的推送密钥，现在收不到通知。请管理员在 \(place)里重新配", then: "配好后会自动恢复")
        case .ready, nil: permission == .denied ? Problem(why: "系统里没有允许 Navi 发通知", then: "允许后会自动打开") : opening ? nil : problem
        }
        return said.map { "\($0.why)。" + (isWaiting ? "\($0.then)。" : "") }
    }

    /// 只差系统里那一下。
    var needsSystemSettings: Bool { permission == .denied && (hub == .ready || hub == nil) }

    // MARK: 连接

    /// 连上了，或者打开应用时接着上回的连接。同一台 Hub 换了 key，开没开照旧，用新 key 重新登记。
    func attach(_ account: Account) {
        let before = self.account
        self.account = account.viaHub ? account : nil
        if record?.hub != self.account?.url { record = nil }
        if let before, before != account { visit += 1; record?.token = nil; fresh = false; hub = nil; problem = nil }
        refresh()
    }

    /// 离开这台 Hub：手机当场不再接收，Hub 那边的注销由 `Task` 去办，等不等它随意。
    @discardableResult
    func leave() -> Task<Void, Never> {
        let api = api, id = record?.deviceId, pass = record?.relay, hub = account?.url
        visit += 1
        tries += 1
        account = nil
        record = nil
        self.hub = nil
        problem = nil
        opening = false
        fresh = false
        phone.silence()
        phone.sweep()
        guard let api, let hub, id != nil || pass != nil else { return Task {} }
        // 也排在队里：马上又连回来重新登记的话，不会被这一声晚到的注销删掉。
        return queue(at: hub) {
            if let id { try? await api.unregisterPush(id) }
            await self.revoke(pass)
        }
    }

    // MARK: 动作

    /// 打开应用、回到前台：权限可能在系统设置里改过，令牌可能换了，上次没登记上、没注销掉的接着办。要通知的还得问一声 Hub：
    /// 密钥可能撤了，登记可能没了，手机上记着的不算数。
    @discardableResult
    func refresh() -> Task<Void, Never> { queue { await self.settle(asking: self.isWanted) } }

    /// 设置页打开着：没要通知也问，开关拨不拨得动看它。
    @discardableResult
    func check() -> Task<Void, Never> { queue { await self.settle(asking: true) } }

    @discardableResult
    func turn(_ on: Bool) -> Task<Void, Never> {
        guard let account else { return Task {} }
        record = PushRecord(hub: account.url, wanted: on, deviceId: record?.deviceId, relay: record?.relay)
        problem = nil
        opening = on
        tries += 1
        guard on else { phone.silence(); return refresh() }
        let mine = tries
        return Task {
            if await phone.permission() == .undecided { await phone.ask() }
            await refresh().value
            if mine == tries { opening = false }
        }
    }

    /// 在这部手机上跑起了一条任务。头一回就顺势问要不要通知：问过的、自己关掉的、Hub 发不出的，都不问。
    @discardableResult
    func ran() -> Task<Void, Never> {
        guard account != nil, record == nil, !asking else { return Task {} }
        asking = true
        let mine = visit
        return Task {
            defer { asking = false }
            guard await phone.permission() == .undecided else { return }
            await queue { await self.askHub() }.value
            guard mine == visit, record == nil, hub == .ready else { return }
            await turn(true).value
        }
    }

    // MARK: 一步步办

    private var api: API? { account.map { API(client: Client(base: $0.url, credential: $0.credential, transport: transport)) } }

    /// 轮到时已经不在这台 Hub 上了，这一步就不办。
    private func queue(_ step: @escaping @MainActor () async -> Void) -> Task<Void, Never> {
        let hub = account?.url
        return queue(at: hub ?? "") { if self.account?.url == hub { await step() } }
    }

    /// 上一台 Hub 半天不应声，不耽误新的这台。
    private func queue(at hub: String, _ step: @escaping @MainActor () async -> Void) -> Task<Void, Never> {
        let before = lines[hub]
        let task = Task { await before?.value; await step() }
        lines[hub] = task
        return task
    }

    /// 问到了没有。
    @discardableResult
    private func askHub() async -> Bool {
        guard let api else { return false }
        let mine = visit
        do {
            let status = try await api.pushStatus()
            guard mine == visit else { return false }
            via = status.relay
            hub = switch status.reason {
            case _ where status.ready: .ready
            case "key_rejected": .rejected
            case "relay_refused": .refused(status.detail ?? "推送中转不给这台 Hub 发")
            default: status.knowsRelay ? .off : .unconfigured
            }
            if let id = record?.deviceId, !status.devices.contains(where: { $0.id == id }) {
                record?.deviceId = nil
                record?.token = nil
                // 多半是中转说凭证没了，Hub 才删的。
                record?.relay?.renewed = nil
            }
            // 还没登记上的，那句原因留到登记上为止。
            if !isWaiting { problem = nil }
            return true
        } catch {
            if mine == visit { missed(error) }
            return false
        }
    }

    private func settle(asking: Bool) async {
        let mine = visit
        let now = await phone.permission()
        guard mine == visit else { return }
        if permission != now { permission = now }
        let reached = asking ? await askHub() : false
        guard mine == visit, let api, let record else { return }
        if record.wanted, now == .allowed { await register(api, mine, reached) }
        else if record.deviceId != nil || record.relay != nil { await unregister(api, mine) }
    }

    private func register(_ api: API, _ mine: Int, _ reached: Bool) async {
        do {
            let token = try await phone.token(), key = try phone.sealKey()
            guard mine == visit, let record, record.wanted else { return }
            if fresh, record.token == token, record.sealKey == key, record.relay.map({ PushRelay(url: $0.url, hub: $0.hub) }) == via { return }
            // 系统换了令牌，登记着的那个就收不到了。
            if record.token != token { self.record?.token = nil }
            guard reached else { return }
            fresh = false
            let before = record.relay
            let pass = if let via { try await enter(via, token) } else { nil as RelayPass? }
            guard mine == visit, self.record != nil else { await revoke(pass); return }
            // 旧的那份先留着：Hub 换过来之前，还从那边收。
            if let pass { self.record?.relay = pass }
            // 等中转的这会儿关掉了：后面排着的那一步去作废。
            guard isWanted else { return }
            let device = try await api.registerPush(PushRegistration(token: pass == nil ? token : nil, relay: pass.map { .init(url: $0.url, grant: $0.grant) }, environment: phone.environment,
                                                                     name: phone.name, sealKey: key, topic: phone.topic, replaces: record.deviceId))
            guard mine == visit, let now = self.record else { try? await api.unregisterPush(device.id); return }
            self.record?.deviceId = device.id
            // 等应答的这会儿关掉了：后面排着的那一步去注销。
            guard now.wanted else { return }
            self.record?.token = token
            self.record?.sealKey = key
            self.record?.relay = pass
            fresh = true
            problem = nil
            // 换过来了，原来那份不要了。
            if let before, before.grant != pass?.grant { await revoke(before) }
        } catch { if mine == visit, isWanted, !(error is CancellationError) { missed(error) } }
    }

    /// 在中转登记，证明令牌是这部手机的：它往令牌上发一条带验证码的通知，收到了报回去。登记过、不久前续过的不用再去。
    private func enter(_ relay: PushRelay, _ token: String) async throws -> RelayPass {
        let at = try Relay(relay.url, transport: transport)
        let last = record?.relay.flatMap { $0.url == relay.url ? $0 : nil }
        if let last, last.hub == relay.hub, record?.token == token, let renewed = last.renewed, abs(renewed.timeIntervalSinceNow) < Self.renewEvery { return last }
        let answer = try await at.register(.init(token: token, environment: phone.environment, topic: phone.topic, hub: relay.hub, grant: last?.grant, secret: last?.secret))
        if var last, answer.grant == last.grant { last.renewed = .now; return last }
        guard let challenge = answer.challenge else { throw Said("推送中转的答复看不懂") }
        let given = try await at.confirm(challenge, code: phone.code(for: challenge))
        return RelayPass(url: relay.url, hub: relay.hub, grant: given.grant, secret: given.secret, renewed: .now)
    }

    /// 作废了没有。
    @discardableResult
    private func revoke(_ pass: RelayPass?) async -> Bool {
        guard let pass, let relay = try? Relay(pass.url, transport: transport) else { return true }
        return (try? await relay.revoke(pass)) != nil
    }

    private func unregister(_ api: API, _ mine: Int) async {
        phone.silence()
        record?.token = nil
        if let id = record?.deviceId {
            var gone = true
            do { try await api.unregisterPush(id) }
            // key 作废了，拿它登记的本来就不算数；旧 Hub 没有登记这回事。
            catch let error as APIError where error.status == 401 || error.status == 404 {}
            catch { gone = false }
            if gone, mine == visit, record?.deviceId == id { record?.deviceId = nil }
        }
        // 自己的 Hub 连不上也照样作废：没有它，Hub 那边留着的也发不出来。
        guard mine == visit, let pass = record?.relay, await revoke(pass) else { return }
        if mine == visit, record?.relay == pass { record?.relay = nil }
    }

    private func missed(_ error: any Error) {
        switch (error as? APIError)?.status {
        case 404: hub = .tooOld; problem = nil; record?.token = nil
        case 401: problem = Problem(why: "这把 key 不能用了，要换一把", then: "换好后会自动恢复"); record?.token = nil
        default:
            let why = error is Said ? error.said : "\(error is APIError ? "Hub 没办成" : "没连上 Hub")：\(error.said)"
            problem = Problem(why: why.hasSuffix("。") ? String(why.dropLast()) : why, then: "下次打开应用会再试")
        }
    }
}
