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
    /// 开始接收，回苹果给的令牌。
    func token() async throws -> String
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
}

/// 手机通知：在 Hub 上登记这部手机。一次登记管这个账号名下所有电脑；直连电脑的没有这回事。
///
/// 人要不要（`isWanted`）和此刻收不收得到（`isOn`）是两回事：要了没成的一直记着、接着试，也随时能说不要了。
///
/// 要对外做的几步（问 Hub、登记、注销）按 Hub 各排一列，一个个来，每一步都照那一刻的 `record` 办，不照排进来时的。换了连接、换了 key
/// `visit` 就变了：还在途的那一步回来不写进新的连接，登记上了就当场退掉。
@MainActor @Observable
final class Notifier {
    enum HubSide: Equatable, Sendable { case ready, unconfigured, rejected, tooOld }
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
        case .unconfigured: Problem(why: "Hub 上还没有推送密钥，现在收不到通知。请管理员在 \(place)里配好", then: "配好后会自动恢复")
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
        let api = api, id = record?.deviceId, hub = account?.url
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
        guard let api, let id, let hub else { return Task {} }
        // 也排在队里：马上又连回来重新登记的话，不会被这一声晚到的注销删掉。
        return queue(at: hub) { try? await api.unregisterPush(id) }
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
        record = PushRecord(hub: account.url, wanted: on, deviceId: record?.deviceId, token: nil)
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
            hub = status.ready ? .ready : status.reason == "key_rejected" ? .rejected : .unconfigured
            if let id = record?.deviceId, !status.devices.contains(where: { $0.id == id }) { record?.deviceId = nil; record?.token = nil }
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
        else if let id = record.deviceId { await unregister(api, id, mine) }
    }

    private func register(_ api: API, _ mine: Int, _ reached: Bool) async {
        do {
            let token = try await phone.token()
            guard mine == visit, let record, record.wanted else { return }
            if fresh, record.token == token { return }
            // 系统换了令牌，登记着的那个就收不到了。
            if record.token != token { self.record?.token = nil }
            guard reached else { return }
            let device = try await api.registerPush(PushRegistration(token: token, environment: phone.environment, name: phone.name, replaces: record.deviceId))
            guard mine == visit, let now = self.record else { try? await api.unregisterPush(device.id); return }
            self.record?.deviceId = device.id
            // 等应答的这会儿关掉了：后面排着的那一步去注销。
            guard now.wanted else { return }
            self.record?.token = token
            fresh = true
            problem = nil
        } catch { if mine == visit, isWanted, !(error is CancellationError) { missed(error) } }
    }

    private func unregister(_ api: API, _ id: String, _ mine: Int) async {
        phone.silence()
        record?.token = nil
        do { try await api.unregisterPush(id) }
        // key 作废了，拿它登记的本来就不算数；旧 Hub 没有登记这回事。
        catch let error as APIError where error.status == 401 || error.status == 404 {}
        catch { return }
        if mine == visit, record?.deviceId == id { record?.deviceId = nil }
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
