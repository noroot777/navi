import Foundation
import Observation

/// 列表为什么没拉到。
enum LinkTrouble: Equatable, Sendable {
    /// 连得上 Hub，自己那台不在线。
    case offline(HubOffline)
    /// 凭证不作数了，等不来，得重新连。
    case revoked
    case down(String)
}

/// 正看着的那台电脑上的东西。每台电脑、每次连接各一个：换到别处就换一个新的，旧的那个还在途的应答写回它自己，不会冒充
/// 新的那台的内容。
@MainActor @Observable
final class Desk {
    let api: API
    /// 直连时是 nil。
    private(set) var machine: MachineRef?
    let drafts: Drafts
    /// 问过一次就记着的：装了哪些技能、能跑哪些模型。
    @ObservationIgnored var skills: [String: [Skill]] = [:]
    @ObservationIgnored var models: [String: ModelCatalog] = [:]
    @ObservationIgnored var providerModels: [String: [String]] = [:]

    private(set) var projects: [Project] = []
    private(set) var tasks: [TaskItem] = []
    private(set) var batches: [Batch] = []
    var projectId: String? { didSet { if projectId != oldValue { chose(projectId) } } }
    @ObservationIgnored private let chose: (String?) -> Void
    /// 拉成过一轮没有。没拉成之前，空列表不等于「还没有项目」。
    private(set) var loaded = false
    private(set) var trouble: LinkTrouble?

    /// 所有读写排在一条线上；`link` 另记哪一轮的结果说了算（连没连上由它说）。
    @ObservationIgnored private var clock = 0
    @ObservationIgnored private var link = 0
    @ObservationIgnored private var projectLedger = Ledger()
    @ObservationIgnored private var taskLedger = Ledger()
    @ObservationIgnored private var batchLedger = Ledger()

    /// 正在保存的那几条（编号），界面据它锁住开关。
    private(set) var saving: Set<String> = []
    @ObservationIgnored private var lastWrite: [String: (turn: Int, saving: Saving)] = [:]

    init(api: API, machine: MachineRef? = nil, drafts: Drafts = Drafts(), projectId: String? = nil, chose: @escaping (String?) -> Void = { _ in }) {
        self.api = api
        self.projectId = projectId
        self.chose = chose
        self.machine = machine
        self.drafts = drafts
    }

    var project: Project? { projects.first { $0.id == projectId } }
    func task(_ id: String) -> TaskItem? { tasks.first { $0.id == id } }

    func renamed(_ machine: MachineRef) {
        if self.machine != machine { self.machine = machine }
    }

    /// 要去读了，或者刚办成一件事：排个号。
    func tick() -> Int {
        clock += 1
        return clock
    }

    /// 拉一轮。几轮叠在一起时，连没连上只认发得最晚的那一轮。回的错只给要据它办事的人（Hub 说这台没了）；后面那轮
    /// 已经有结果了，这一轮的错就不再作数。
    @discardableResult
    func refresh() async -> (any Error)? {
        let turn = tick()
        do {
            async let projects = api.projects()
            async let tasks = api.tasks()
            async let batches = api.batches()
            let (p, t, b) = try await (projects, tasks, batches)
            guard turn > link else { return nil }
            link = turn
            if let p = projectLedger.merge(p, into: self.projects, turn), self.projects != p { self.projects = p }
            if let t = taskLedger.merge(t, into: self.tasks, turn), self.tasks != t { self.tasks = t }
            if let b = batchLedger.merge(b, into: self.batches, turn), self.batches != b { self.batches = b }
            if project == nil { projectId = self.projects.first?.id }
            loaded = true
            if trouble != nil { trouble = nil }
            return nil
        } catch {
            guard turn > link, !(error is CancellationError), (error as? URLError)?.code != .cancelled else { return nil }
            link = turn
            let found: LinkTrouble = switch error {
            case let error as HubOfflineError: .offline(error.body)
            case let error as APIError where error.status == 401: .revoked
            case let error as APIError: .down("Navi 暂时答不上来：\(error.message)")
            case is NotNavi: .down("\(api.client.base.hostLabel) 的答复看不懂，检查一下地址是不是换了别的程序")
            default: .down(api.client.base.unreachableText)
            }
            if trouble != found { trouble = found }
            return error
        }
    }

    // MARK: 改已有的一条

    /// 先把眼前的改过来再去存，没存成改回去。同一条上一笔没存完，后一笔等它。应答里那一份不收：它是哪一刻的说不准，
    /// 存完由调用的人再拉一轮对齐。
    func change(batch id: String, _ edit: @escaping (inout Batch) -> Void, by work: @escaping () async throws -> Void) -> Saving {
        change(id, \.batches, \.batchLedger, edit, work)
    }

    func change(project id: String, _ edit: @escaping (inout Project) -> Void, by work: @escaping () async throws -> Void) -> Saving {
        change(id, \.projects, \.projectLedger, edit, work)
    }

    /// 存完给结果：nil = 存上了。
    typealias Saving = Task<(any Error)?, Never>

    private func change<Item: Identifiable>(
        _ id: String, _ items: ReferenceWritableKeyPath<Desk, [Item]>, _ ledger: ReferenceWritableKeyPath<Desk, Ledger>,
        _ edit: @escaping (inout Item) -> Void, _ work: @escaping () async throws -> Void
    ) -> Saving where Item.ID == String {
        func at() -> Int? { self[keyPath: items].firstIndex { $0.id == id } }
        /// 眼前的先改过来，回原来那一份。
        func begin() -> Item? {
            self[keyPath: ledger].hold(id)
            guard let at = at() else { return nil }
            let old = self[keyPath: items][at]
            edit(&self[keyPath: items][at])
            return old
        }
        let before = lastWrite[id]?.saving, now = before == nil ? begin() : nil, turn = tick()
        saving.insert(id)
        let mine = Saving {
            var old = now
            if let before { _ = await before.value; old = begin() }
            var failed: (any Error)?
            do { try await work() } catch {
                failed = error
                if let old, let at = at() { self[keyPath: items][at] = old }
            }
            self[keyPath: ledger].release(id, tick())
            if lastWrite[id]?.turn == turn { lastWrite[id] = nil; saving.remove(id) }
            return failed
        }
        lastWrite[id] = (turn, mine)
        return mine
    }

    // 下面几样不给 `turn` 就是手上刚办成的；给了是那一刻读到的，已经有更新的就不收，回 false。

    @discardableResult
    func put(_ task: TaskItem, read turn: Int? = nil) -> Bool {
        guard taskLedger.land(task.id, turn ?? tick()) else { return false }
        if let at = tasks.firstIndex(where: { $0.id == task.id }) { if tasks[at] != task { tasks[at] = task } } else { tasks.insert(task, at: 0) }
        return true
    }

    func drop(task id: String, read turn: Int? = nil) {
        if taskLedger.land(id, turn ?? tick()) { tasks.removeAll { $0.id == id } }
    }

    // 刚建好的：列表里已经有了就听列表的，建的那一刻回来的那份只会更旧。

    func add(_ task: TaskItem) { if self.task(task.id) == nil { put(task) } }

    func add(_ project: Project) {
        if !projects.contains(where: { $0.id == project.id }), projectLedger.land(project.id, tick()) { projects.append(project) }
    }

    func add(_ batch: Batch) {
        if !batches.contains(where: { $0.id == batch.id }), batchLedger.land(batch.id, tick()) { batches.append(batch) }
    }

    func drop(batch id: String) {
        if batchLedger.land(id, tick()) { batches.removeAll { $0.id == id } }
    }
}

/// 写了一半、还没发出去的字。只在内存里，关掉应用就没了；按「写给哪台电脑」分开放。
@MainActor @Observable
final class Drafts {
    private var texts: [String: String] = [:]

    subscript(key: String) -> String {
        get { texts[key] ?? "" }
        set { texts[key] = newValue.isEmpty ? nil : newValue }
    }

    /// 发成了，扔掉发出去的那一份；应答来之前又改成了别的就留着。
    func sent(_ key: String, _ text: String) {
        if texts[key] == text { texts[key] = nil }
    }
}
