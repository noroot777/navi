import Foundation

/// 一台电脑上的接口。只有这里知道路径。
struct API: Sendable {
    var client: Client

    private struct Empty: Encodable {}

    private func get<T: Decodable>(_ path: String, _ query: [String: String?] = [:]) async throws -> T {
        try await client.json(client.request("GET", path, query: query))
    }

    private func list<T: Decodable>(_ path: String, _ query: [String: String?] = [:]) async throws -> [T] {
        let rows: Lossy<T> = try await get(path, query)
        return rows.items
    }

    private func send<T: Decodable>(_ method: String, _ path: String, query: [String: String?] = [:], _ body: some Encodable = Empty()) async throws -> T {
        try await client.json(client.request(method, path, query: query, body: body))
    }

    private func tell(_ method: String, _ path: String, _ body: some Encodable = Empty(), timeout: TimeInterval? = nil) async throws {
        _ = try await client.data(client.request(method, path, body: body, timeout: timeout))
    }

    func id(_ value: String) -> String { value.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_."))) ?? value }

    // MARK: 我是谁

    func me() async throws -> AuthState { try await get("/auth/state") }
    func hubMachines() async throws -> [HubMachine] { try await list("/hub/machines") }

    /// 从电脑的设备名册里退出：断开以后，这台手机的凭证当场作废。
    func leave() async throws {
        let access: RemoteAccess = try await get("/remote-access")
        if let mine = access.devices.first(where: { $0.current == true }) { try await tell("DELETE", "/remote-access/devices/\(id(mine.id))") }
    }

    // MARK: 手机通知（Hub 自己答，不带哪台电脑）

    func pushStatus() async throws -> PushStatus { try await client.json(client.request("GET", "/hub/push", timeout: Client.probeTimeout)) }
    func registerPush(_ phone: PushRegistration) async throws -> PushDevice {
        try await client.json(client.request("POST", "/hub/push/devices", body: phone, timeout: Client.probeTimeout))
    }
    func unregisterPush(_ device: String) async throws { try await tell("DELETE", "/hub/push/devices/\(id(device))", timeout: Client.probeTimeout) }

    // MARK: 项目

    func projects() async throws -> [Project] { try await list("/projects") }
    func createProject(name: String, repoPath: String?) async throws -> Project { try await send("POST", "/projects", ["name": name, "repoPath": repoPath]) }
    /// 改个设置电脑上当场就好；等的时候界面锁着，断了线别让人等五分钟。
    func setWorktreeDefault(_ projectId: String, _ on: Bool) async throws { try await tell("PATCH", "/projects/\(id(projectId))", ["useWorktreeDefault": on], timeout: Client.readTimeout) }
    func branches(_ projectId: String) async throws -> Branches { try await get("/projects/\(id(projectId))/branches") }
    /// 项目头像那张图。带上版本，跟网页要的是同一个地址。
    func avatar(_ projectId: String, _ image: AvatarImage) async throws -> Data {
        try await client.data(client.request("GET", "/projects/\(id(projectId))/avatar-image", query: ["src": image.source.rawValue, "v": image.version]))
    }
    func fetchRemotes(_ projectId: String) async throws { try await tell("POST", "/projects/\(id(projectId))/git/fetch", ["remote": nil as String?]) }

    // MARK: 任务

    struct NewTask: Encodable, Sendable {
        var projectId: String
        var groupId: String?
        var title: String
        var body: String
        var attachments: [String] = []
        var mode = "single"
        var agentType: String
        var executorId: String?
        var model: String?
        var reasoningEffort: String?
        var autoTitle = true
        var useWorktree: Bool
        var worktreeBase: String?
    }

    func tasks() async throws -> [TaskItem] { try await list("/tasks") }
    /// 单取一条：比列表里多出正文，和只有任务页才看的那两样。
    struct FullTask: Decodable, Sendable {
        var item: TaskItem
        var hold: TaskHold
        init(from decoder: Decoder) throws {
            item = try TaskItem(from: decoder)
            hold = try TaskHold(from: decoder)
        }
    }
    func task(_ task: String) async throws -> FullTask { try await get("/tasks/\(id(task))") }
    func createTask(_ task: NewTask) async throws -> TaskItem { try await send("POST", "/tasks", task) }
    func run(_ task: String) async throws { try await tell("POST", "/tasks/\(id(task))/run") }
    func retry(_ task: String) async throws { try await tell("POST", "/tasks/\(id(task))/retry") }
    func stop(_ task: String) async throws { try await tell("POST", "/tasks/\(id(task))/stop") }
    func archive(_ task: String) async throws -> ArchiveResult { try await send("POST", "/tasks/\(id(task))/archive") }
    func unarchive(_ task: String) async throws -> UnarchiveResult { try await send("POST", "/tasks/\(id(task))/unarchive") }

    /// 任务一删，留在磁盘上的工作区和分支在界面上就再没有入口了：删之前先问还留着什么。
    func workspace(_ task: String) async throws -> WorkspaceLeftover { try await get("/tasks/\(id(task))/workspace") }
    func delete(_ task: String, with leftover: WorkspaceLeftover?) async throws -> DeleteResult {
        try await send("DELETE", "/tasks/\(id(task))", query: ["worktree": leftover?.path == nil ? nil : "1", "branch": leftover?.branch == nil ? nil : "1"])
    }
    func forceDiscard(projectId: String, task: String, _ leftover: WorkspaceLeftover) async throws -> DiscardResult {
        struct Body: Encodable { var taskId: String; var worktree: Bool; var branch: Bool; var force = true }
        return try await send("POST", "/projects/\(id(projectId))/workspaces/discard", Body(taskId: task, worktree: leftover.path != nil, branch: leftover.branch != nil))
    }

    /// `agent` = 点名哪个执行器。
    func reply(_ task: String, _ text: String, attachments: [String] = [], at: Date? = nil, key: String? = nil, agent: String? = nil) async throws -> ReplyResult {
        struct Body: Encodable { var text: String; var attachments: [String]?; var sendAt: String?; var clientKey: String?; var agent: String? }
        return try await send("POST", "/tasks/\(id(task))/reply", Body(text: text, attachments: attachments.isEmpty ? nil : attachments, sendAt: at.map(Instant.iso), clientKey: key, agent: agent))
    }
    func answer(_ task: String, _ answer: Answer) async throws -> AnswerResult { try await send("POST", "/tasks/\(id(task))/answer", answer) }
    func schedule(_ task: String) async throws -> Schedule { try await get("/tasks/\(id(task))/schedule") }
    func unschedule(_ task: String) async throws { try await tell("DELETE", "/tasks/\(id(task))/schedule") }
    func schedule(_ task: String, once at: Date) async throws { try await tell("PUT", "/tasks/\(id(task))/schedule", ["kind": "once", "at": Instant.iso(at)]) }
    func schedule(_ task: String, cron: String) async throws { try await tell("PUT", "/tasks/\(id(task))/schedule", ["kind": "cron", "cron": cron]) }

    // MARK: Bot

    func bots() async throws -> [Bot] { try await list("/bots") }
    struct BotContext: Decodable, Sendable { var compacting: Bool }
    func context(of bot: String) async throws -> BotContext { try await get("/bots/\(id(bot))/context") }
    func dispatched(by bot: String) async throws -> [BotDay] { try await list("/bots/\(id(bot))/dispatched") }
    func taskReads() async throws -> ReadBook { try await get("/task-reads") }
    func saw(owner: String, _ reads: [String: ReadMark]) async throws -> ReadBook {
        struct Body: Encodable { var owner: String; var reads: [String: ReadMark] }
        return try await client.json(client.request("PUT", "/task-reads", body: Body(owner: owner, reads: reads), timeout: Client.readTimeout))
    }

    // MARK: 会话

    func sessions(_ task: String) async throws -> [Session] { try await list("/tasks/\(id(task))/sessions") }
    /// 会话正文，只取手上那份（`held`）后面新长出来的。老电脑不认得 `have`，给的就是整份。
    func output(_ session: String, after held: SessionText? = nil) async throws -> SessionText {
        let reply = try await client.answer(client.request("GET", "/sessions/\(id(session))/output", query: ["have": held?.cursor ?? ""]))
        return try SessionText(reply, after: held)
    }
    func notices(_ session: String) async throws -> [SessionNotice] { try await list("/sessions/\(id(session))/notices") }
    /// 执行过程，只回跟手上那份（`have`）不一样的。老电脑没有这个接口。
    func process(_ task: String, have: String?) async throws -> ProcessOutline.Reply { try await get("/tasks/\(id(task))/process", ["have": have]) }
    /// `from` 不给就是最后那一页。
    func steps(_ task: String, _ key: ProcessKey, from: Int?, count: Int) async throws -> ProcessPage {
        try await get("/tasks/\(id(task))/process/steps", ["turn": key.turn, "line": key.line, "from": from.map { String($0) }, "count": String(count)])
    }
    func step(_ task: String, _ key: ProcessKey, _ row: String) async throws -> ProcessDetail {
        try await get("/tasks/\(id(task))/process/step", ["turn": key.turn, "line": key.line, "id": row])
    }
    func pending(_ task: String) async throws -> [PendingMessage] { try await list("/tasks/\(id(task))/scheduled-messages") }
    func cancelPending(_ message: String) async throws { try await tell("DELETE", "/scheduled-messages/\(id(message))") }
    func monitors(_ task: String) async throws -> [Monitor] { try await list("/tasks/\(id(task))/monitors") }
    func stopMonitor(_ monitor: String) async throws { try await tell("POST", "/monitors/\(id(monitor))/stop", ["reason": "手机端停止"]) }
    func olderReviews(_ task: String) async throws -> OlderReviews { try await get("/tasks/\(id(task))/review") }
    /// 一场场派出去的审查。只有自由工作流的任务有，别的任务去问会被回绝。
    func reviewRuns(_ task: String) async throws -> ReviewRuns { try await get("/tasks/\(id(task))/free-workflow") }
    /// 一次写，能原样再发一遍：请求号和正文都定死了，电脑按号认，发几遍也只办一次（server/src/request-receipts.ts）。
    struct Once: Equatable, Sendable {
        var id = UUID().uuidString
        var method: String
        var path: String
        var body: Data
        fileprivate init(_ method: String, _ path: String, _ body: some Encodable) throws {
            self.method = method
            self.path = path
            self.body = try JSONEncoder().encode(body)
        }
    }
    /// 派出去那一下电脑要先记好这一轮、再叫起审查者；等久了多半是断了，拿同一个号再问。
    func review(_ once: Once) async throws -> ReviewRuns {
        var request = try client.request(once.method, once.path, timeout: 30)
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.setValue(once.id, forHTTPHeaderField: "x-navi-request-id")
        request.httpBody = once.body
        return try await client.json(request)
    }
    func reviewers() async throws -> [Reviewer] { try await list("/reviewer-profiles") }
    func dispatchReview(_ task: String, _ order: ReviewOrder) throws -> Once { try Once("POST", "/tasks/\(id(task))/free-workflow/review", order) }
    /// `version` = 看到的是哪一版预约；电脑上已经不是它就不存、不删。
    func reserveReview(_ task: String, _ order: ReviewOrder, over version: String?) throws -> Once { try Once("PUT", "/tasks/\(id(task))/free-workflow/review-reservation", Over(order: order, version: version)) }
    func cancelReviewReservation(_ task: String, over version: String?) throws -> Once { try Once("DELETE", "/tasks/\(id(task))/free-workflow/review-reservation", Over(version: version)) }
    func repairReview(_ task: String) throws -> Once { try Once("POST", "/tasks/\(id(task))/free-workflow/review/repair", Empty()) }
    private struct Over: Encodable {
        var order: ReviewOrder?
        var version: String?
        enum CodingKeys: CodingKey { case version }
        func encode(to encoder: Encoder) throws {
            try order?.encode(to: encoder)
            var c = encoder.container(keyedBy: CodingKeys.self)
            // 从没约过也要说出来：不写就是不核对。
            try c.encode(version, forKey: .version)
        }
    }
    func screenshot(_ task: String, of round: ReviewRound, name: String) async throws -> Data {
        let path = round.runId == nil ? "review/file" : "free-workflow/review-file"
        return try await client.data(client.request("GET", "/tasks/\(id(task))/\(path)", query: ["run": round.runId, "round": String(round.round), "name": name]))
    }

    // MARK: 分组

    func batches() async throws -> [Batch] { try await list("/groups") }
    func createBatch(name: String, projectId: String) async throws -> Batch { try await send("POST", "/groups", ["name": name, "mode": "parallel", "projectId": projectId]) }
    func patchBatch(_ batch: String, name: String? = nil, mode: BatchMode? = nil) async throws {
        try await tell("PATCH", "/groups/\(id(batch))", ["name": name, "mode": mode?.rawValue].compactMapValues { $0 }, timeout: Client.readTimeout)
    }
    func deleteBatch(_ batch: String) async throws { try await tell("DELETE", "/groups/\(id(batch))") }
    func runBatch(_ batch: String) async throws { try await tell("POST", "/groups/\(id(batch))/run", timeout: Client.readTimeout) }
    func pauseBatch(_ batch: String) async throws { try await tell("POST", "/groups/\(id(batch))/pause", timeout: Client.readTimeout) }

    // MARK: 执行器

    func executors() async throws -> [ExecutorProfile] { try await list("/agents") }
    func detectAgents() async throws -> [DetectedAgent] { try await list("/agents/detect") }
    func providers() async throws -> [Provider] { try await list("/llm-providers") }
    func cliModels(_ type: String) async throws -> [ModelCatalog] { try await list("/agents/models", ["type": type]) }
    func providerModels(_ provider: Provider) async throws -> [String] {
        struct Models: Decodable { var models: [String] }
        let found: Models = try await send("POST", "/llm-providers/models", ["protocol": provider.protocol, "baseUrl": provider.baseUrl, "id": provider.id])
        return found.models
    }
    func skills(agent: String, projectId: String) async throws -> [Skill] {
        let found: SkillList = try await get("/skills", ["agentType": agent, "projectId": projectId])
        return found.skills
    }
}
