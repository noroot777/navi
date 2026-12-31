import Foundation

enum TaskStatus: String, TolerantEnum {
    case backlog, queued, running, idle, paused, done, failed, canceled, unknown
    case awaitingReview = "awaiting_review"
    static let fallback = TaskStatus.unknown

    var label: String {
        switch self {
        case .backlog: "待排期"
        case .queued: "排队中"
        case .running: "运行中"
        case .idle: "待命"
        case .awaitingReview: "等待审核"
        case .paused: "暂停中"
        case .done: "完成"
        case .failed: "失败"
        case .canceled: "已取消"
        case .unknown: "状态未知"
        }
    }

    var canArchive: Bool { self != .running && self != .queued && self != .unknown }
}

enum TaskStage: String, TolerantEnum {
    case implemented, verifying, verified, merged, accepted, unknown
    case verifyFailed = "verify_failed"
    case awaitingAcceptance = "awaiting_acceptance"
    static let fallback = TaskStage.unknown

    var label: String? {
        switch self {
        case .implemented: "已实现"
        case .verifying: "验证中"
        case .verified: "已验证"
        case .verifyFailed: "未通过验证"
        case .awaitingAcceptance: "待验收"
        case .merged: "已合并"
        case .accepted: "验收完成"
        case .unknown: nil
        }
    }

    /// 盖过章了。
    var isAccepted: Bool { self == .accepted || self == .merged }
}

enum TaskMode: String, TolerantEnum {
    case single, team, duet
    static let fallback = TaskMode.single
}

struct QuestionItem: Codable, Sendable, Hashable {
    var question: String
    var options: [String]?
}

struct Handoff: Decodable, Sendable, Hashable {
    var direction: String?
    var pending: Bool

    enum CodingKeys: CodingKey { case direction, pending }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        direction = c.maybe(.direction)
        pending = c.flag(.pending)
    }
}

struct Prerequisites: Decodable, Sendable, Hashable {
    struct Link: Decodable, Sendable, Hashable { var step: String }
    var steps: [String]
    var waiting: Bool
    var blocked: String?

    enum CodingKeys: CodingKey { case prerequisites, waiting, blocked }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        steps = c.list(.prerequisites, of: Link.self).map(\.step)
        waiting = c.flag(.waiting)
        blocked = c.maybe(.blocked)
    }
}

struct MergeConflict: Decodable, Sendable, Hashable {
    struct Handed: Decodable, Sendable, Hashable { var state: String }
    var handoff: Handed?
    /// 已经交给它、正在解。
    var inHand: Bool { handoff?.state == "queued" || handoff?.state == "working" }
}

/// 列表里的一条任务（`GET /tasks`）；正文只有单取时才有。
struct TaskItem: Decodable, Sendable, Hashable, Identifiable {
    var id: String
    var projectId: String
    var groupId: String?
    var parentId: String?
    /// 派它的那条任务。跟 `parentId`（团队执行者）是两回事；老电脑不说。
    var dispatchedBy: String?
    /// 派它的是哪个 Bot；不是 Bot 派的没有。
    var dispatchedByBot: BotSource?
    var scheduleId: String?
    var title: String
    var body: String?
    var mode: TaskMode
    /// 审查记在哪儿由它定：`free` 是一场场派审，别的是更早那种一轮一轮的验证。
    var workflowMode: String?
    var status: TaskStatus
    var stage: TaskStage?
    var pinnedAt: Double?
    var labels: [String]
    var agentType: String?
    var executorLabel: String?
    var createdAt: Date
    var updatedAt: Date
    var endedAt: Date?
    var archived: Bool
    var archivedAt: Date?
    var acceptedMergeMethod: String?
    var acceptedMergeCommit: String?
    var verifyRound: Int?
    var question: String?
    var questionOptions: [String]
    var questionItems: [QuestionItem]
    /// 这是哪一次提问：同样的话再问一次也是另一次。老电脑不说。
    var questionOccurrence: String?
    var handoff: Handoff?
    var acceptGateRunning: Bool
    var monitorRunning: Bool
    var upstreamStalled: Bool
    var disputeOpen: Bool
    /// 有它的就是哪个 Bot 的对话本身：列表接口不给，只有单取才拿得到。
    var botId: String?
    var prerequisites: Prerequisites?
    var mergeConflict: MergeConflict?

    enum CodingKeys: CodingKey {
        case id, projectId, groupId, parentId, dispatchedBy, dispatchedByBot, scheduleId, title, body, mode, workflowMode, status, stage, pinnedAt, labels, agentType, executorLabel
        case createdAt, updatedAt, endedAt, archived, archivedAt, acceptedMergeMethod, acceptedMergeCommit, verifyRound
        case question, questionOptions, questionItems, questionOccurrence, handoff
        case acceptGateRunning, monitorRunning, upstreamStalled, disputeOpen, botId, prerequisites, mergeConflict
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        projectId = try c.decode(String.self, forKey: .projectId)
        groupId = c.maybe(.groupId)
        parentId = c.maybe(.parentId)
        dispatchedBy = c.maybe(.dispatchedBy, as: String.self).flatMap { $0.isEmpty ? nil : $0 }
        dispatchedByBot = c.maybe(.dispatchedByBot)
        scheduleId = c.maybe(.scheduleId)
        title = c.maybe(.title) ?? ""
        body = c.maybe(.body)
        mode = c.maybe(.mode) ?? .single
        workflowMode = c.maybe(.workflowMode)
        status = c.maybe(.status) ?? .unknown
        stage = c.maybe(.stage)
        pinnedAt = c.maybe(.pinnedAt)
        labels = c.maybe(.labels) ?? []
        agentType = c.maybe(.agentType)
        executorLabel = c.maybe(.executorLabel)
        createdAt = c.date(.createdAt) ?? .distantPast
        updatedAt = c.date(.updatedAt) ?? .distantPast
        endedAt = c.date(.endedAt)
        archived = c.flag(.archived)
        archivedAt = c.date(.archivedAt)
        acceptedMergeMethod = c.maybe(.acceptedMergeMethod)
        acceptedMergeCommit = c.maybe(.acceptedMergeCommit)
        verifyRound = c.maybe(.verifyRound)
        question = c.maybe(.question, as: String.self).flatMap { $0.isEmpty ? nil : $0 }
        questionOptions = c.maybe(.questionOptions) ?? []
        questionItems = c.list(.questionItems)
        questionOccurrence = c.maybe(.questionOccurrence)
        handoff = c.maybe(.handoff)
        acceptGateRunning = c.flag(.acceptGateRunning)
        monitorRunning = c.flag(.monitorRunning)
        upstreamStalled = c.flag(.upstreamStalled)
        disputeOpen = c.flag(.disputeOpen)
        botId = c.maybe(.botId)
        prerequisites = c.maybe(.prerequisites)
        mergeConflict = c.maybe(.mergeConflict)
    }

    var displayTitle: String { title.isEmpty ? "无标题" : title }
    var isAccepted: Bool { stage?.isAccepted ?? false }
    /// 合进了工作区、还欠一步提交。
    var hasPendingAcceptCommit: Bool { acceptedMergeMethod == "no_commit" && (acceptedMergeCommit ?? "").isEmpty }
}
