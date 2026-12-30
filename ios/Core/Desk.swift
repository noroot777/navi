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

    func put(_ project: Project) {
        guard projectLedger.land(project.id, tick()) else { return }
        if let at = projects.firstIndex(where: { $0.id == project.id }) { projects[at] = project } else { projects.append(project) }
    }

    func put(_ batch: Batch) {
        guard batchLedger.land(batch.id, tick()) else { return }
        if let at = batches.firstIndex(where: { $0.id == batch.id }) { batches[at] = batch } else { batches.append(batch) }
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
