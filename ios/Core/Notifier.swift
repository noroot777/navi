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
/// 要对外做的几步（问 Hub、登记、注销）排成一列一个个来，每一步都照那一刻的 `record` 办，不照排进来时的。换了连接、换了 key
/// `visit` 就变了：还在途的那一步回来不写进新的连接，登记上了就当场退掉。
@MainActor @Observable
final class Notifier {
    enum HubSide: Equatable, Sendable { case ready, unconfigured, rejected, tooOld }

    private(set) var permission: PushPermission?
    private(set) var hub: HubSide?
    /// 刚才没办成的原因。
    private(set) var problem: String?
    /// 正在打开。
    private(set) var opening = false
    private(set) var record: PushRecord? { didSet { if record != oldValue { keep(record) } } }

    @ObservationIgnored private var account: Account?
    /// 这次打开应用以后登记过了没有：每次打开都登记一回，个人 key 重置过、Hub 丢了登记都靠它补上。
    @ObservationIgnored private var fresh = false
    @ObservationIgnored private var asking = false
    @ObservationIgnored private var visit = 0
    @ObservationIgnored private var line: Task<Void, Never>?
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

    /// 此刻真的收得到：系统准了，也在 Hub 上登记着。
    var isOn: Bool { permission == .allowed && record?.wanted == true && record?.deviceId != nil && record?.token != nil }

    /// 人要不要。正在重新登记的那一小会儿 `isOn` 是关的，那时到的照样该弹。
    var isWanted: Bool { record?.wanted == true }

    /// 开关此刻拨不拨得动。关总是关得掉；开要 Hub 发得出、系统没拒绝过。
    var canTurn: Bool { !opening && (isOn || (hub == .ready && permission != .denied)) }

    /// 开着却收不到、或者打不开的原因。
    var hint: String? {
        let place = "Hub 网页的「我的账号 → 手机通知」"
        switch hub {
        case .tooOld: return "这台 Hub 的版本太旧，还发不了手机通知。请 Hub 的管理员升级。"
        case .unconfigured: return "Hub 上还没有推送密钥，现在收不到通知。请管理员在\(place)里配好。"
        case .rejected: return "苹果不认 Hub 上的推送密钥，现在收不到通知。请管理员在\(place)里重新配。"
        case .ready, nil: break
        }
        if permission == .denied { return "系统里没有允许 Navi 发通知。" }
        return isOn || opening ? nil : problem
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
        let api = api, id = record?.deviceId
        visit += 1
        account = nil
        record = nil
        hub = nil
        problem = nil
        opening = false
        fresh = false
        phone.silence()
        phone.sweep()
        guard let api, let id else { return Task {} }
        // 也排在队里：马上又连回来重新登记的话，不会被这一声晚到的注销删掉。
        return queue { try? await api.unregisterPush(id) }
    }

    // MARK: 动作

    /// 打开应用、回到前台：权限可能在系统设置里改过，令牌可能换了，上次没登记上、没注销掉的接着办。
    @discardableResult
    func refresh() -> Task<Void, Never> { queue { await self.settle() } }

    /// 设置页打开着：再问一声 Hub 发不发得出、这部手机还在不在它那里。
    @discardableResult
    func check() -> Task<Void, Never> { queue { await self.askHub(); await self.settle() } }

    @discardableResult
    func turn(_ on: Bool) -> Task<Void, Never> {
        guard let account else { return Task {} }
        record = PushRecord(hub: account.url, wanted: on, deviceId: record?.deviceId, token: nil)
        problem = nil
        opening = on
        guard on else { phone.silence(); return refresh() }
        let mine = visit
        return Task {
            if await phone.permission() == .undecided { await phone.ask() }
            await refresh().value
            if mine == visit { opening = false }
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

    private func queue(_ step: @escaping @MainActor () async -> Void) -> Task<Void, Never> {
        let before = line
        let task = Task { await before?.value; await step() }
        line = task
        return task
    }

    private func askHub() async {
        guard let api else { return }
        let mine = visit
        do {
            let status = try await api.pushStatus()
            guard mine == visit else { return }
            hub = status.ready ? .ready : status.reason == "key_rejected" ? .rejected : .unconfigured
            problem = nil
            if let id = record?.deviceId, !status.devices.contains(where: { $0.id == id }) { record?.deviceId = nil; record?.token = nil }
        } catch { if mine == visit { missed(error) } }
    }

    private func settle() async {
        let mine = visit
        let now = await phone.permission()
        guard mine == visit else { return }
        if permission != now { permission = now }
        guard let api, let record else { return }
        if record.wanted, now == .allowed { await register(api, mine) }
        else if let id = record.deviceId { await unregister(api, id, mine) }
    }

    private func register(_ api: API, _ mine: Int) async {
        do {
            let token = try await phone.token()
            guard mine == visit, let record, record.wanted else { return }
            if fresh, record.token == token { return }
            // 系统换了令牌，登记着的那个就收不到了。
            if record.token != token { self.record?.token = nil }
            let device = try await api.registerPush(PushRegistration(token: token, environment: phone.environment, name: phone.name, replaces: record.deviceId))
            guard mine == visit, let now = self.record else { try? await api.unregisterPush(device.id); return }
            self.record?.deviceId = device.id
            // 等应答的这会儿关掉了：后面排着的那一步去注销。
            guard now.wanted else { return }
            self.record?.token = token
            fresh = true
            problem = nil
        } catch { if mine == visit, record?.wanted == true { missed(error) } }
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
        case 401: problem = "这把 key 不能用了，换一把再打开通知。"; record?.token = nil
        default: problem = error is Said ? error.said : "没连上 Hub：\(error.said)"
        }
    }
}
