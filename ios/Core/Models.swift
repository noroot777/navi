import Foundation

struct Project: Decodable, Sendable, Hashable, Identifiable {
    struct Health: Decodable, Sendable, Hashable { var isRepo: Bool }
    private struct RepoIcon: Decodable { var version: String }
    var id: String
    var name: String
    var avatar: ProjectAvatar
    /// 仓库里找到的那张图标的版本；没找到、或者电脑还不会找，是 nil。
    var repoIcon: String?
    var useWorktreeDefault: Bool
    var isRepo: Bool
    var createdAt: Date

    enum CodingKeys: CodingKey { case id, name, avatar, repoIcon, useWorktreeDefault, health, createdAt }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = c.maybe(.name) ?? ""
        avatar = c.maybe(.avatar) ?? .repo
        repoIcon = c.maybe(.repoIcon, as: RepoIcon.self)?.version
        useWorktreeDefault = c.maybe(.useWorktreeDefault) ?? true
        isRepo = c.maybe(.health, as: Health.self)?.isRepo ?? false
        createdAt = c.date(.createdAt) ?? .distantPast
    }
}

enum BatchMode: String, TolerantEnum {
    case parallel, serial
    static let fallback = BatchMode.parallel
    var label: String { self == .parallel ? "并行" : "串行" }
}

/// 分组（服务端叫 Group，这里避开 SwiftUI 的同名类型）。
struct Batch: Decodable, Sendable, Hashable, Identifiable {
    var id: String
    var projectId: String
    var name: String
    var mode: BatchMode
    var paused: Bool
    var ownerTaskId: String?
    var createdAt: Date

    enum CodingKeys: CodingKey { case id, projectId, name, mode, paused, ownerTaskId, createdAt }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        projectId = try c.decode(String.self, forKey: .projectId)
        name = c.maybe(.name) ?? ""
        mode = c.maybe(.mode) ?? .parallel
        paused = c.flag(.paused)
        ownerTaskId = c.maybe(.ownerTaskId)
        createdAt = c.date(.createdAt) ?? .distantPast
    }

    var label: String { "\(name) · \(mode.label)" }

    /// 整组能做什么：有没开跑的才给「运行」，有在跑、在排的才给「暂停」。
    func actions(_ members: [TaskItem]) -> (canRun: Bool, canPause: Bool) {
        (paused || members.contains { $0.status == .backlog || $0.status == .paused },
         !paused && members.contains { $0.status == .running || $0.status == .queued })
    }
}

struct Session: Decodable, Sendable, Hashable, Identifiable {
    var id: String
    var role: String
    var agentType: String
    var startedAt: Date?
    var turnStartedAt: Date?
    var endedAt: Date?
    /// 最近一次说完一轮的时刻，电脑给的原样；老电脑不说。
    var lastTurnEnd: String?

    enum CodingKeys: CodingKey { case id, role, agentType, startedAt, turnStartedAt, endedAt, turnEnds }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        role = c.maybe(.role) ?? "single"
        agentType = c.maybe(.agentType) ?? ""
        startedAt = c.date(.startedAt)
        turnStartedAt = c.date(.turnStartedAt)
        endedAt = c.date(.endedAt)
        lastTurnEnd = c.maybe(.turnEnds, as: [String: String?].self)?.values.compactMap { $0 }.max()
    }

    var speaker: String {
        switch role {
        case "reviewer": "审查 · \(agentType)"
        case "advisor": "顾问 · \(agentType)"
        default: agentType
        }
    }
}

struct SessionNotice: Decodable, Sendable, Hashable {
    var at: String
    var text: String
}

/// 会话正文，和它是哪一版（server/src/session-output-since.ts）。
struct SessionText: Sendable, Equatable {
    var text: String
    var cursor: String?

    init(text: String, cursor: String?) { self.text = text; self.cursor = cursor }

    /// 接着手上那份的后面。答的是纯文字（老电脑），就是整份，哪怕那段文字自己长得像一截。
    init(_ reply: HTTPReply, after held: SessionText?) throws {
        struct More: Decodable { var cursor: String; var keep: Int; var text: String }
        guard reply.json else { text = String(decoding: reply.data, as: UTF8.self); return }
        guard let more = try? JSONDecoder().decode(More.self, from: reply.data) else { throw NotNavi() }
        guard more.keep > 0 else { (text, cursor) = (more.text, more.cursor); return }
        if let held, more.text.isEmpty, more.keep == held.text.utf8.count { (text, cursor) = (held.text, more.cursor); return }
        guard let held, more.keep <= held.text.utf8.count, let kept = String(held.text.utf8.prefix(more.keep)) else { throw NotNavi() }
        (text, cursor) = (kept + more.text, more.cursor)
    }
}

/// 待发送的一条：定时的、排队的，或者哨兵推来的。
struct PendingMessage: Decodable, Sendable, Hashable, Identifiable {
    var id: String
    var text: String
    var attachments: [String]
    var mode: String
    var sendAt: Date?
    /// 发它时带的凭据；老电脑不说。
    var clientKey: String?
    private var status: String?
    /// 还等着发。
    var waiting: Bool { status == nil || status == "pending" }
    var canceled: Bool { status == "canceled" }
    var fromMonitor: Bool
    /// 送给 Bot 的：派出的任务回来了，或者它的定时到点了。
    var forBot: Bool
    var forReview: Bool
    /// 点了名的执行器。
    var agent: String?
    /// 排着的那一行写什么。
    var shown: String

    enum CodingKeys: CodingKey { case id, text, attachments, mode, sendAt, clientKey, status, origin, sessionRole, agent }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        text = c.maybe(.text) ?? ""
        attachments = c.maybe(.attachments) ?? []
        mode = c.maybe(.mode) ?? "timed"
        sendAt = c.date(.sendAt)
        clientKey = c.maybe(.clientKey)
        status = c.maybe(.status)
        let origin = c.maybe(.origin, as: String.self)
        let wake = origin == "bot-wake", schedule = origin?.hasPrefix("bot-schedule:") == true
        forBot = wake || schedule
        fromMonitor = origin != nil && !forBot
        forReview = c.maybe(.sessionRole, as: String.self) != nil
        agent = c.maybe(.agent)
        shown = wake ? BotInput.wakeLine : schedule ? BotInput.errand(text) : text.isEmpty ? "[附件]" : UserText(text).text
    }

    var waitText: String {
        switch mode {
        case "queued": "排队中"
        case "after": "等任务完成"
        default: sendAt.map { Instant.short($0) } ?? ""
        }
    }
}

/// 到点从头再跑一遍这个任务。
struct Schedule: Decodable, Sendable, Equatable {
    var kind: String
    var at: Date?
    var cron: String?
    var enabled: Bool

    enum CodingKeys: CodingKey { case kind, at, cron, enabled }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = try c.decode(String.self, forKey: .kind)
        at = c.date(.at)
        cron = c.maybe(.cron)
        enabled = c.flag(.enabled)
    }

    var words: String { kind == "once" ? at.map { Instant.short($0) } ?? "" : Cron.words(cron ?? "") }
}

struct Monitor: Decodable, Sendable, Hashable, Identifiable {
    var id: String
    var description: String
    var running: Bool
    var events: Int
    /// 智能体自带的那种，进程不归 Navi 管，停不掉。
    var canStop: Bool

    enum CodingKeys: CodingKey { case id, kind, description, status, events }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        description = c.maybe(.description) ?? ""
        running = c.maybe(.status, as: String.self) == "running"
        events = c.maybe(.events) ?? 0
        canStop = c.maybe(.kind, as: String.self) != "claude"
    }
}

struct Skill: Decodable, Sendable, Hashable, Identifiable {
    var command: String
    var description: String
    var source: String
    var native: Bool

    enum CodingKeys: CodingKey { case command, description, source, native }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        command = try c.decode(String.self, forKey: .command)
        description = c.maybe(.description) ?? ""
        source = c.maybe(.source) ?? ""
        native = c.flag(.native)
    }

    var id: String { "\(source):\(command)" }
}

struct SkillList: Decodable, Sendable {
    var skills: [Skill]
    enum CodingKeys: CodingKey { case skills }
    init(from decoder: Decoder) throws { skills = try decoder.container(keyedBy: CodingKeys.self).list(.skills) }
}

// MARK: - 执行器

struct ExecutorProfile: Decodable, Sendable, Hashable, Identifiable {
    var id: String
    var name: String
    var type: String
    var model: String?
    var reasoningEffort: String?
    var providerId: String?
    var isDefault: Bool

    enum CodingKeys: CodingKey { case id, name, type, model, reasoningEffort, providerId, isDefault }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        type = try c.decode(String.self, forKey: .type)
        name = c.maybe(.name) ?? type
        model = c.maybe(.model)
        reasoningEffort = c.maybe(.reasoningEffort)
        providerId = c.maybe(.providerId)
        isDefault = c.flag(.isDefault)
    }
}

struct DetectedAgent: Decodable, Sendable, Hashable {
    var type: String
    var available: Bool
}

struct Provider: Decodable, Sendable, Hashable, Identifiable {
    var id: String
    var name: String
    var `protocol`: String
    var baseUrl: String
    var model: String?
}

struct ModelCatalog: Decodable, Sendable, Hashable {
    var type: String
    var models: [String]
    var modelEfforts: [String: [String]]?
    var modelEffortsIncomplete: Bool?
}

struct RemoteBranch: Decodable, Sendable, Hashable {
    var ref: String
    var fullRef: String
    var branch: String
}

struct Branches: Decodable, Sendable, Hashable {
    var branches: [String]
    var remoteBranches: [RemoteBranch]
    var remotes: [String]

    enum CodingKeys: CodingKey { case branches, remoteBranches, remotes }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        branches = c.maybe(.branches) ?? []
        remoteBranches = c.list(.remoteBranches)
        remotes = c.maybe(.remotes) ?? []
    }
}

// MARK: - 归档、删除之后磁盘上还剩什么

struct WorkspaceLeftover: Decodable, Sendable, Hashable {
    var path: String?
    var branch: String?
    var isEmpty: Bool { (path ?? "").isEmpty && (branch ?? "").isEmpty }
}

struct DiscardResult: Decodable, Sendable, Hashable {
    var worktreeError: String?
    var branchError: String?
    var problem: String? {
        let said = [worktreeError, branchError].compactMap { $0 }.filter { !$0.isEmpty }
        return said.isEmpty ? nil : said.joined(separator: "\n\n")
    }
}

struct DeleteResult: Decodable, Sendable {
    var leftover: WorkspaceLeftover?
    var cleanup: DiscardResult?
}

struct ArchiveCleanup: Decodable, Sendable {
    struct Item: Decodable, Sendable {
        var path: String?
        var branch: String?
        var worktreeRemoved: Bool?
        var branchDeleted: Bool?
        var worktreeError: String?
        var branchError: String?
    }
    var mode: String?
    var items: [Item]?
    var skipped: String?

    /// 删了什么、什么没删掉，一句话；没什么可说是 nil。
    var summary: String? {
        guard mode != "none" else { return nil }
        let items = (items ?? []).filter { $0.path != nil || $0.branch != nil }
        guard !items.isEmpty else { return skipped }
        var done: [String] = []
        let removed = items.count { $0.worktreeRemoved == true }
        if removed > 0 { done.append(removed > 1 ? "\(removed) 个工作区" : "工作区") }
        let branches = items.filter { $0.branchDeleted == true }.compactMap(\.branch)
        if !branches.isEmpty { done.append("分支 \(branches.joined(separator: "、"))") }
        let kept = items.flatMap { item -> [String] in
            var said: [String] = []
            if let path = item.path, item.worktreeRemoved != true { said.append("工作区 \(path) 还留着（\(item.worktreeError ?? "删除失败")）") }
            if let branch = item.branch, item.branchDeleted != true { said.append("分支 \(branch) 还留着（\(item.branchError ?? "未删除")）") }
            return said
        }
        let all = (done.isEmpty ? [] : ["已清理 \(done.joined(separator: " 和 "))"]) + [skipped].compactMap { $0 } + kept
        return all.isEmpty ? nil : all.joined(separator: "；")
    }
}

struct ArchiveResult: Decodable, Sendable { var cleanup: ArchiveCleanup? }
struct UnarchiveResult: Decodable, Sendable { var restoreNote: String? }

struct ReplyResult: Decodable, Sendable {
    var scheduled: Bool?
    var message: PendingMessage?
    /// 这一句是斜杠命令，当场执行了；`recorded` = 结果已经写进会话。
    var command: Bool?
    var text: String?
    var recorded: Bool?
    /// Bot 对话的压缩、清空，也是当场执行；`pending` = 压缩要过一会儿才完。
    var contextCommand: String?
    var pending: Bool?
}

/// `queued` = 收下了，但前面还有人在跑，排着。
struct AnswerResult: Decodable, Sendable { var queued: Bool? }

// MARK: - 连接

struct AuthUser: Decodable, Sendable, Hashable { var id: String?; var role: String? }

struct AuthState: Decodable, Sendable {
    var mode: String
    var workplace: String?
    var needsSetup: Bool
    var needsAccessKey: Bool
    var user: AuthUser?
    var homeDir: String?

    enum CodingKeys: CodingKey { case mode, workplace, needsSetup, needsAccessKey, user, homeDir }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        mode = try c.decode(String.self, forKey: .mode)
        workplace = c.maybe(.workplace)
        needsSetup = c.flag(.needsSetup)
        needsAccessKey = c.flag(.needsAccessKey)
        user = c.maybe(.user)
        homeDir = c.maybe(.homeDir)
    }

    var isMulti: Bool { mode == "multi" }
    /// Hub：多人，而且各自在自己的电脑上干活。
    var isHub: Bool { isMulti && workplace == "local" }
}

struct PairTicket: Decodable, Sendable, Hashable {
    var id: String
    var secret: String
    var code: String
}

struct PairClaim: Decodable, Sendable {
    var status: String
    var token: String?
}

struct PairToken: Decodable, Sendable { var token: String }

struct RemoteAccess: Decodable, Sendable {
    struct Device: Decodable, Sendable {
        var id: String
        var current: Bool?
    }
    var devices: [Device]
}

/// Hub 名下的一台电脑。
struct HubMachine: Decodable, Sendable, Hashable, Identifiable {
    var id: String
    var name: String
    var online: Bool
    var lastSeenAt: Date?

    enum CodingKeys: CodingKey { case id, name, online, lastSeenAt }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = c.maybe(.name) ?? ""
        online = c.flag(.online)
        lastSeenAt = c.date(.lastSeenAt)
    }

    var ref: MachineRef { MachineRef(id: id, name: name) }
    var seenText: String {
        if online { return "在线" }
        return lastSeenAt.map { "不在线，上次在线是 \(Instant.seen($0))" } ?? "还没连上过"
    }
}

/// 手机记得的一台电脑。名字跟着编号存：它解绑以后列表里查不到了，还得说得出是哪台。
struct MachineRef: Codable, Sendable, Hashable {
    var id: String
    var name: String

    /// 给人看的名字；重名才跟上编号。
    func label(among machines: [HubMachine]) -> String {
        let shown = name.isEmpty ? id : name
        return machines.contains { $0.id != id && $0.name == name } ? "\(shown) · \(id)" : shown
    }
}

/// 经 Hub 时电脑不在线（Hub 回的 503）。
struct HubOffline: Decodable, Sendable, Hashable {
    struct LastSeen: Decodable, Sendable, Hashable {
        var at: String?
        var version: String?
    }
    var hubOffline: Bool
    var bound: Bool?
    var lastSeen: LastSeen?

    static let howToBind = "在 Hub 网页的「我的账号 → 绑定本机」拿一个绑定码，填进自己电脑上 Navi 的「设置 → Hub」"

    /// `name` 只在名下有好几台时给。
    func text(name: String?, now: Date = .now) -> String {
        if bound == false { return "你的账号还没绑定本机：\(Self.howToBind)" }
        let version = lastSeen?.version.map { "（版本 \($0)）" } ?? ""
        let seen = lastSeen?.at.flatMap(Instant.parse).map { "，上次在线是 \(Instant.seen($0, now: now))\(version)" } ?? ""
        return name.map { "「\($0)」不在线\(seen)。在那台电脑上打开 Navi，它会自动连回来" }
            ?? "你的 Navi 不在线\(seen)。在自己电脑上打开 Navi，它会自动连回来"
    }
}
