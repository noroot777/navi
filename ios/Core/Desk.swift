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
    let files: AttachmentFiles
    let bots: Bots
    let strays: Strays
    /// 那台电脑的附件放在哪个目录，认得出消息里的哪些路径能取回来看。用到才问，没问到的每拉一轮再问。
    private(set) var uploads: String?
    @ObservationIgnored private var wantsUploads = false
    /// 老电脑没有这个接口，不用再问。
    @ObservationIgnored private var hidesUploads = false
    /// 问过一次就记着的：装了哪些技能、能跑哪些模型。
    @ObservationIgnored var skills: [String: [Skill]] = [:]
    @ObservationIgnored var models: [String: ModelCatalog] = [:]
    @ObservationIgnored var providerModels: [String: [String]] = [:]
    @ObservationIgnored private var boards: [String: ReviewBoard] = [:]

    private(set) var projects: [Project] = []
    private(set) var tasks: [TaskItem] = []
    private(set) var batches: [Batch] = []
    var projectId: String? { didSet { if projectId != oldValue { chose(projectId) } } }
    @ObservationIgnored private let chose: (String?) -> Void
    /// 从这部手机上跑起了什么，办成了叫一声。
    @ObservationIgnored let ran: () -> Void
    /// 拉成过一轮没有。没拉成之前，空列表不等于「还没有项目」。
    private(set) var loaded = false
    private(set) var trouble: LinkTrouble?

    /// 所有读写排在一条线上；`link` 另记哪一轮的结果说了算（连没连上由它说）。
    @ObservationIgnored private let clock: Clock
    @ObservationIgnored private var link = 0
    @ObservationIgnored private var projectLedger = Ledger()
    @ObservationIgnored private var taskLedger = Ledger()
    @ObservationIgnored private var batchLedger = Ledger()

    /// 正等着电脑回音的那几件，界面据它写「正在……」、锁住那一处。
    private(set) var moving: Set<Move> = []

    init(api: API, machine: MachineRef? = nil, drafts: Drafts = Drafts(), projectId: String? = nil, chose: @escaping (String?) -> Void = { _ in }, ran: @escaping () -> Void = {}) {
        self.api = api
        self.projectId = projectId
        self.chose = chose
        self.ran = ran
        self.machine = machine
        self.drafts = drafts
        files = AttachmentFiles()
        clock = Clock()
        bots = Bots(api: api, clock: clock)
        strays = Strays(api: api, clock: clock)
    }

    func learnUploads() async {
        guard uploads == nil, !hidesUploads else { return }
        wantsUploads = true
        do { uploads = try await api.uploadPlace().uploads } catch { hidesUploads = (error as? APIError)?.status == 404 }
    }

    /// 上回没问到的，图还写成文件名。跟内容变没变无关，每拉一轮补问一次。
    func relearnUploads() async { if wantsUploads { await learnUploads() } }

    var project: Project? { projects.first { $0.id == projectId } }
    func task(_ id: String) -> TaskItem? { tasks.first { $0.id == id } ?? bots.talk(id) }

    func review(_ id: String) -> ReviewBoard {
        if let found = boards[id] { return found }
        let made = ReviewBoard(id: id, desk: self)
        boards[id] = made
        return made
    }

    func renamed(_ machine: MachineRef) {
        if self.machine != machine { self.machine = machine }
    }

    /// 要去读了，或者刚办成一件事：排个号。
    func tick() -> Int { clock.tick() }

    /// 拉一轮。几轮叠在一起时，连没连上只认发得最晚的那一轮。回的错只给要据它办事的人（Hub 说这台没了）；后面那轮
    /// 已经有结果了，这一轮的错就不再作数。
    @discardableResult
    func refresh() async -> (any Error)? {
        let turn = tick()
        // 不等它：Bot 那几条接口慢了、没有，都不碍着列表。
        Task { await bots.refresh() }
        do {
            async let projects = api.projects()
            async let tasks = api.tasks()
            async let batches = api.batches()
            let (p, t, b) = try await (projects, tasks, batches)
            guard turn > link else { return nil }
            link = turn
            if let p = projectLedger.merge(p, into: self.projects, turn), self.projects != p { self.projects = p }
            if let t = taskLedger.merge(t, into: self.tasks, turn), self.tasks != t {
                strays.gone(Set(self.tasks.map(\.id)).subtracting(t.map(\.id)), read: turn)
                self.tasks = t
            }
            if let b = batchLedger.merge(b, into: self.batches, turn), self.batches != b { self.batches = b }
            if project == nil { projectId = self.projects.first?.id }
            loaded = true
            if trouble != nil {
                trouble = nil
                strays.doubt()
            }
            await relearnUploads()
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

    /// 对分组、项目做的一件事。
    struct Move: Hashable, Sendable {
        enum Kind: Sendable { case set, run, pause, delete }
        var kind: Kind
        var id: String
    }

    /// 改分组、整组运行和暂停、删分组、改项目默认值都从这里走。画的一直是电脑上的样子，等着回音的记在 `moving` 里，电脑确认了
    /// 才变。同一件事一次一个，没回音之前不接第二下；暂停是单独一件，运行没回音也照样当场发出去。没等到回音不等于没办成：
    /// 照电脑上的重读一遍，状态不对由人再点一次（用户 2026-12-31 定的）。
    /// `done` 把电脑刚答应的写进名单。应答里整行那一份不收：它是哪一刻的说不准。
    func move(_ kind: Move.Kind, _ id: String, by work: () async throws -> Void, done: () -> Void = {}) async -> Moved {
        let move = Move(kind: kind, id: id)
        guard moving.insert(move).inserted else { return .busy }
        var result = Moved.done
        do { try await work(); done() } catch { result = .failed(error) }
        // 先照电脑上的读一遍再放开，不让人对着旧样子点。
        await refresh()
        moving.remove(move)
        return result
    }

    enum Moved {
        case done, busy, failed(any Error)
        /// 给人看的那一句；办成了、或者那件事本来就在等，不说。
        func notice(_ title: String) -> Notice? {
            guard case .failed(let error) = self else { return nil }
            return error is URLError ? Notice("没等到电脑回音", "不知道办成没有。这里会照电脑上的刷新，状态不对就再点一次。") : Notice(title, error)
        }
    }

    func isMoving(_ kind: Move.Kind, _ id: String) -> Bool { moving.contains(Move(kind: kind, id: id)) }

    func patch(batch id: String, name: String? = nil, mode: BatchMode? = nil) async -> Moved {
        await move(.set, id) { try await api.patchBatch(id, name: name, mode: mode) } done: {
            guard batchLedger.land(id, tick()), let at = batches.firstIndex(where: { $0.id == id }) else { return }
            if let name { batches[at].name = name }
            if let mode { batches[at].mode = mode }
        }
    }

    func run(batch id: String) async -> Moved { await move(.run, id) { try await api.runBatch(id) } done: { ran() } }
    func pause(batch id: String) async -> Moved { await move(.pause, id) { try await api.pauseBatch(id) } }
    func delete(batch id: String) async -> Moved { await move(.delete, id) { try await api.deleteBatch(id) } done: { drop(batch: id) } }

    /// 这个项目的新任务默认用不用单独的工作区。
    func setWorktreeDefault(_ id: String, _ on: Bool) async -> Moved {
        await move(.set, id) { try await api.setWorktreeDefault(id, on) } done: {
            guard projectLedger.land(id, tick()), let at = projects.firstIndex(where: { $0.id == id }) else { return }
            projects[at].useWorktreeDefault = on
        }
    }

    // 归档、取回会带上名下的一起走，带了谁只有电脑知道：不在手上先改，重读回来再一起变。

    func archive(_ id: String) async throws -> ArchiveResult {
        let result = try await api.archive(id)
        await refresh()
        return result
    }

    func unarchive(_ id: String) async throws -> UnarchiveResult {
        let result = try await api.unarchive(id)
        await refresh()
        return result
    }

    // 下面几样不给 `turn` 就是手上刚办成的；给了是那一刻读到的，已经有更新的就不收，回 false。

    @discardableResult
    func put(_ task: TaskItem, read turn: Int? = nil) -> Bool {
        let turn = turn ?? tick()
        if let done = bots.put(task, read: turn) { return done }
        guard taskLedger.land(task.id, turn) else { return false }
        if let at = tasks.firstIndex(where: { $0.id == task.id }) { if tasks[at] != task { tasks[at] = task } } else { tasks.insert(task, at: 0) }
        return true
    }

    func drop(task id: String, read turn: Int? = nil) {
        let turn = turn ?? tick()
        bots.drop(id, read: turn)
        strays.gone([id], read: turn)
        if taskLedger.land(id, turn) { tasks.removeAll { $0.id == id } }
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
    @ObservationIgnored private var trays: [String: Tray] = [:]

    /// 说不准送到没有的那一句，字和附件都放回了草稿：再发之前先看看它是不是已经到了。
    struct Unsure { var key: String; var text: String; var paths: [String] }
    @ObservationIgnored var unsure: [String: Unsure] = [:]

    subscript(key: String) -> String {
        get { texts[key] ?? "" }
        set { texts[key] = newValue.isEmpty ? nil : newValue }
    }

    /// 跟着这份草稿的附件。
    func tray(_ key: String) -> Tray {
        if let found = trays[key] { return found }
        let made = Tray()
        trays[key] = made
        return made
    }

    /// 都不要了，附件的原件一起删。
    func clear() {
        trays.values.forEach { $0.clear() }
        texts = [:]
        trays = [:]
        unsure = [:]
    }

    /// 发成了，扔掉发出去的那一份；应答来之前又改成了别的就留着。
    func sent(_ key: String, _ text: String) {
        if texts[key] == text { texts[key] = nil }
    }
}
