import Foundation
import Observation

/// 一次连接：直连一台电脑，或者经 Hub 看名下的某一台。
///
/// 经 Hub 时**没定下是哪台就没有 desk**，也就一条业务请求都发不出去。会答名单的 Hub 才核对请求里带的编号；没有名单的旧 Hub
/// 带什么都转给绑着的那一台，所以停下来说要升级。
@MainActor @Observable
final class Connection {
    let account: Account
    let avatars: AvatarAlbum
    private(set) var desk: Desk? { didSet { if desk !== oldValue, !retired { moved() } } }
    /// 名下的电脑，先绑的在前；还没问到是 nil。
    private(set) var machines: [HubMachine]?
    /// 正等人选一台。`gone` 是刚解绑的那台的名字。
    private(set) var choosing: Choosing?
    /// 名单没问到、停在这里：给人看的原因。照样每一轮再问。
    private(set) var problem: String?

    struct Choosing: Equatable, Sendable { var gone: String? }

    @ObservationIgnored private let transport: Transport
    @ObservationIgnored private let shelf: Shelf
    @ObservationIgnored private let remember: (MachineRef) -> Void
    /// 眼前换了一台电脑（或者一台都没有了）。换的那一下就叫，后面接着做的事排在它后头。
    @ObservationIgnored private let moved: () -> Void
    /// 在这部手机上跑起了一条任务。
    @ObservationIgnored private let ran: () -> Void
    @ObservationIgnored private var retired = false
    /// 上次看的那台，等名单确认。
    @ObservationIgnored private var resuming: MachineRef?
    /// 离开一台时把它留着，切回来先画出来。
    @ObservationIgnored private var kept: [String: Desk] = [:]
    @ObservationIgnored private var issued = 0
    @ObservationIgnored private var applied = 0

    init(account: Account, remembered: MachineRef?, shelf: Shelf, transport: @escaping Transport = Client.live, remember: @escaping (MachineRef) -> Void = { _ in },
         moved: @escaping () -> Void = {}, ran: @escaping () -> Void = {}, draw: @escaping AvatarAlbum.Draw = { _ in nil }) {
        self.account = account
        avatars = AvatarAlbum(account: account, draw: draw)
        self.shelf = shelf
        self.transport = transport
        self.remember = remember
        self.moved = moved
        self.ran = ran
        if account.viaHub { resuming = remembered } else { desk = makeDesk(nil) }
    }

    /// 换了连接、断开了。还在途的应答只写回它自己，不再动外面的：页面、记着的电脑和项目、通知、存在手机上的头像图都是下一个
    /// 连接的了。
    func retire() {
        retired = true
        avatars.close()
    }

    private func makeDesk(_ machine: MachineRef?) -> Desk {
        let client = Client(base: account.url, credential: account.credential, machineId: machine?.id, transport: transport)
        return Desk(api: API(client: client), machine: machine, drafts: shelf.drafts(account, machine?.id),
                    projectId: shelf.projects[machine?.id ?? ""], chose: { [weak self] in if let self, !retired { shelf.projects[machine?.id ?? ""] = $0 } },
                    ran: { [weak self] in if let self, !retired { ran() } })
    }

    /// 名下有好几台时当前这台怎么称呼；只有一台时是 nil，界面照旧说「你的 Navi」。
    var spokenName: String? {
        guard let machine = desk?.machine, let machines, machines.count > 1 else { return nil }
        return machine.label(among: machines)
    }

    /// 这台电脑上要画的头像。刚连上时 Bot 的名单晚一步到：项目的先拉，等它到了再补。
    func face(_ desk: Desk) async {
        let early = !desk.bots.loaded
        await avatars.fetch(desk.projects, bots: desk.bots.faces(desk.tasks), from: desk.api)
        guard early else { return }
        await desk.bots.settled()
        if desk.bots.loaded { await avatars.fetch(desk.projects, bots: desk.bots.faces(desk.tasks), from: desk.api) }
    }

    /// 拉一轮：先知道是哪一台，再拉它的列表。已经知道时两样一起拉。
    func refresh() async {
        guard account.viaHub else { await desk?.refresh(); return }
        if desk == nil { await sync() }
        else {
            async let list = sync()
            await pull()
            _ = await list
            return
        }
        await pull()
    }

    private func pull() async {
        guard let desk else { return }
        guard let error = await desk.refresh() as? HubMachineError, self.desk === desk else { return }
        if error.unknown, let machine = desk.machine { stop(gone: machine.name, machines?.filter { $0.id != machine.id }) }
        else { stop(gone: nil, machines) }
    }

    /// 人选了一台。
    func use(_ machine: MachineRef) {
        guard desk?.machine?.id != machine.id else { return }
        settle(machine)
        Task { await refresh() }
    }

    /// 通知指的那条任务就在眼前这台的列表里：不用再问，切到它的项目就行。
    func finds(_ note: PushNote) -> Bool {
        guard let desk, desk.machine?.id == note.machineId else { return false }
        // Bot 的对话不在哪个项目里。
        if desk.bots.bot(talking: note.taskId) != nil { return true }
        guard let task = desk.task(note.taskId), task.botId == nil else { return false }
        desk.projectId = task.projectId
        return true
    }

    /// 通知指的是跟哪个 Bot 的对话；普通任务是 nil。找到了才知道。
    func bot(of note: PushNote) -> String? { desk?.bots.bot(talking: note.taskId)?.id ?? desk?.task(note.taskId)?.botId }

    /// 手上的名单可能是切走之前的：问一声，这个 Bot 是不是已经删了。问不到不算。
    func lost(_ note: PushNote) async -> Bool {
        guard let desk, desk.machine?.id == note.machineId else { return false }
        do { _ = try await desk.api.task(note.taskId); return false } catch { return (error as? APIError)?.status == 404 }
    }

    enum Reach: Equatable {
        case there
        /// Bot 已经删了。
        case gone
        case missed(Notice)
    }

    /// 点了一条通知：那台电脑、那条任务都找到了才换过去；没找到就停在原处，回一句为什么。
    func reach(_ note: PushNote) async -> Reach {
        func stay(_ why: String) -> Reach { .missed(Notice(note.fromBot ? "打不开这个对话" : "打不开这条任务", why)) }
        let unbound = "它在的那台电脑已经从你的账号解绑了。"
        // 刚打开应用还没有名单；名单里没有它，可能是后来才绑的。
        if machines?.contains(where: { $0.id == note.machineId }) != true, let missed = await sync() { return stay(missed) }
        guard let machine = machines?.first(where: { $0.id == note.machineId })?.ref else { return stay(unbound) }
        let there = desk?.machine?.id == machine.id ? desk : kept[machine.id]
        let target = there ?? makeDesk(machine)
        let turn = target.tick()
        do {
            var task = try await target.api.task(note.taskId).item
            // 又点了另一条。
            guard !Task.isCancelled else { return .there }
            task.body = nil
            target.put(task, read: turn)
            if desk?.machine?.id != machine.id {
                kept[machine.id] = target
                settle(machine)
                Task { await refresh() }
            } else if desk !== target { desk?.put(task) }
            if task.botId == nil { desk?.projectId = task.projectId }
            return .there
        } catch let error as HubOfflineError { return stay(error.body.text(name: (machines?.count ?? 0) > 1 ? machine.label(among: machines ?? []) : nil)) }
        catch let error as HubMachineError { return stay(error.unknown ? unbound : error.said) }
        catch let error as APIError where error.status == 404 { return note.fromBot ? .gone : stay("它已经不在了，可能在电脑上删掉了。") }
        catch { return stay(error is URLError ? "连不上 Hub：\(error.said)" : error.said) }
    }

    private func settle(_ machine: MachineRef) {
        if let desk, let id = desk.machine?.id { kept[id] = desk }
        desk = kept[machine.id] ?? makeDesk(machine)
        desk?.renamed(machine)
        choosing = nil
        problem = nil
        resuming = nil
        keep(machine)
    }

    private func keep(_ machine: MachineRef) { if !retired { remember(machine) } }

    private func stop(gone: String?, _ machines: [HubMachine]?) {
        if let id = desk?.machine?.id { kept[id] = nil }
        resuming = nil
        desk = nil
        self.machines = machines
        choosing = Choosing(gone: gone)
        problem = nil
    }

    /// 问一遍名单。没问到回原因。
    @discardableResult
    private func sync() async -> String? {
        issued += 1
        let turn = issued
        let ask = API(client: Client(base: account.url, credential: account.credential, transport: transport))
        do {
            let found = try await ask.hubMachines()
            guard turn > applied else { return nil }
            applied = turn
            take(found)
            return nil
        } catch {
            let status = (error as? APIError)?.status
            let said = switch status {
            case 401: "这把 key 不能用了（可能已被重置或停用），到设置里换一把"
            case 404: "这台 Hub 的版本太旧，手机 app 用不了。请 Hub 的管理员升级，升级好了这里会自己接上"
            default: "连不上 Hub：\(error.said)"
            }
            guard turn > applied, !(error is CancellationError), (error as? URLError)?.code != .cancelled else { return said }
            applied = turn
            if let desk {
                // 一时连不上不收走眼前的内容；key 作废、Hub 不核对编号，这样下去哪条请求都不该发。
                guard status == 401 || status == 404 else { return said }
                resuming = desk.machine
                if let id = desk.machine?.id { kept[id] = desk }
                self.desk = nil
            }
            problem = said
            return said
        }
    }

    /// 正在用的那台解绑了，剩下哪怕只有一台也不自己换过去：眼前会整屏变成另一台的，得先让人知道。
    private func take(_ found: [HubMachine]) {
        let current = desk?.machine ?? resuming
        if let current, let same = found.first(where: { $0.id == current.id }) {
            machines = found
            if desk == nil { settle(same.ref) }
            else if desk?.machine != same.ref { desk?.renamed(same.ref); keep(same.ref) }
            problem = nil
            return
        }
        let gone = current?.name ?? choosing?.gone
        if found.count == 1, gone == nil, choosing == nil {
            machines = found
            settle(found[0].ref)
        } else {
            stop(gone: gone, found)
        }
    }
}

/// 换台电脑、重新连一次、关掉再开，都接着上回的来。
@MainActor
final class Shelf {
    private var shelves: [String: Drafts] = [:]
    /// 每台电脑上次看的是哪个项目；直连的那台记在空名下。
    var projects: [String: String] { didSet { if projects != oldValue { keep(projects) } } }
    private let keep: ([String: String]) -> Void

    init(projects: [String: String] = [:], keep: @escaping ([String: String]) -> Void = { _ in }) {
        self.projects = projects
        self.keep = keep
    }

    /// 草稿按「地址 + 谁 + 哪台电脑」收着：凭证失效重新连一次，写了一半的还在；换个人登录就看不到。
    func drafts(_ account: Account, _ machine: String?) -> Drafts {
        let key = "\(account.url)|\(account.user ?? "")|\(machine ?? "")"
        if let found = shelves[key] { return found }
        let made = Drafts()
        shelves[key] = made
        return made
    }

    /// 人自己断开了：下一个连进来的可能是别人。
    func forgetDrafts() {
        shelves.values.forEach { $0.clear() }
        shelves = [:]
    }
}
