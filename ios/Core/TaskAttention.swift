import Foundation

// 「此刻轮到你动手了吗」。判据同 shared/src/task-attention.ts、task-look.ts；那边改了，scripts/test-core.mjs 拿同一批任务
// 对两边的答案，对不上就红。

/// 一条任务前面那颗记号是哪一档。
enum StatusMark: String, Sendable {
    case pending, active, queued, waiting, attention, working, stalled, unaccepted, error
}

enum Tone: String, Sendable { case ask, bad, plain }

struct StatusWord: Hashable, Sendable {
    var text: String
    var tone: Tone = .plain
}

struct StatusLine: Equatable, Sendable {
    /// nil = 没有记号：收了尾，或者归档了。
    var mark: StatusMark?
    /// 第一个是它自己怎么样，后面是另外欠着的事。任务页全写。
    var words: [StatusWord]
    /// 列表里写的那几个：记号自己说得清的（在跑、待验收、收了尾）不再写一遍。
    var brief: [StatusWord]
}

extension TaskItem {
    var isTeamLead: Bool { mode == .team && parentId == nil }
    var isLive: Bool { status == .running || status == .queued || status == .awaitingReview }
    private var isRunningNow: Bool { status == .running || status == .awaitingReview }
    /// 停着的任务有东西在后台替它跑，会自己回来。
    private var isWorkingBehind: Bool { !isRunningNow && (acceptGateRunning || monitorRunning) }
    private var isStalledNow: Bool { upstreamStalled && status == .running }
    var hasFailed: Bool { status == .failed || stage == .verifyFailed }
    var isHandedOut: Bool { handoff?.direction == "out" }

    /// 执行者驳回了一轮审查意见，等人拍板。
    var awaitsRuling: Bool { disputeOpen && !isLive && !isAccepted && !archived && !isHandedOut }

    // 团队从没开过台 ⟺ 不在跑也不在待命。
    private var neverStarted: Bool { status != .running && status != .idle }
    private static func settled(leadLive: Bool, _ workers: [TaskItem]) -> Bool {
        !leadLive && !workers.contains { [.running, .queued, .paused].contains($0.status) }
    }

    /// 干完了、没盖过章。
    func awaitsAcceptance(workers: [TaskItem] = []) -> Bool {
        if isAccepted { return false }
        if stage == .awaitingAcceptance || status == .done { return true }
        return isTeamLead && !neverStarted && Self.settled(leadLive: status == .running, workers)
    }

    /// 停在这儿等你指挥：明着问你、等你裁定驳回，或者验证没过。
    func needsYourCommand(workers: [TaskItem] = []) -> Bool {
        func stuck(_ task: TaskItem) -> Bool { !task.archived && (task.question != nil || task.awaitsRuling || task.stage == .verifyFailed) }
        return stuck(self) || (isTeamLead && workers.contains(where: stuck))
    }

    func mark(workers: [TaskItem] = []) -> StatusMark? {
        if isTeamLead { return teamMark(workers) }
        if question != nil { return .attention }
        if isStalledNow { return .stalled }
        if isWorkingBehind { return .working }
        if status == .failed { return .error }
        // 排在「验证没过」前面：被驳回的正是那一轮没过的结论，下一步是你拍板，不是去看失败。
        if awaitsRuling { return .attention }
        if hasFailed { return .error }
        if status == .paused { return .attention }
        if isRunningNow { return .active }
        if status == .queued { return .queued }
        if status == .backlog {
            if prerequisites?.blocked?.isEmpty == false { return .attention }
            return prerequisites?.waiting == true ? .waiting : .pending
        }
        return parentId == nil && status == .done && !isAccepted ? .unaccepted : nil
    }

    private func teamMark(_ workers: [TaskItem]) -> StatusMark? {
        if question != nil || workers.contains(where: { $0.question != nil }) || awaitsRuling { return .attention }
        if isStalledNow || workers.contains(where: \.isStalledNow) { return .stalled }
        if status == .running || workers.contains(where: \.isRunningNow) { return .active }
        if isWorkingBehind || workers.contains(where: \.isWorkingBehind) { return .working }
        if workers.contains(where: { $0.status == .queued }) { return .queued }
        if status == .paused || workers.contains(where: { $0.status == .paused }) { return .attention }
        if hasFailed { return .error }
        if status == .backlog && workers.allSatisfy({ $0.status == .backlog }) { return .pending }
        let settled = Self.settled(leadLive: false, workers)
        guard settled, !neverStarted, !isAccepted else { return nil }
        return workers.contains(where: \.hasFailed) ? .error : .unaccepted
    }

    private func phrase(_ mark: StatusMark?, workers: [TaskItem]) -> String? {
        switch mark {
        case .attention:
            if question != nil || workers.contains(where: { $0.question != nil }) { return "等你答复" }
            if awaitsRuling { return "等你裁定" }
            return status == .backlog && prerequisites?.blocked?.isEmpty == false ? "开不了工" : "已暂停"
        case .error: return status != .failed && stage == .verifyFailed ? "验证没过" : "失败"
        case .stalled: return "卡在上游"
        case .active: return status == .awaitingReview ? "审查中" : "运行中"
        case .working: return acceptGateRunning ? "跑验收检查" : "等哨兵"
        case .queued: return "排队中"
        case .waiting: return prerequisites?.steps.contains { $0 != "settled" } == true ? "等前置" : "等开工"
        case .unaccepted: return mergeConflict.map { !$0.inHand } == true ? "有冲突" : "待验收"
        case .pending, nil: return nil
        }
    }

    /// 合代码撞上的那件事，手机上只报事实（要它去解在网页上点）。
    private var conflictWord: StatusWord? {
        if let mergeConflict { return mergeConflict.inHand ? StatusWord(text: "正在解决冲突") : StatusWord(text: "有冲突", tone: .ask) }
        return prerequisites?.steps.contains("resolving") == true ? StatusWord(text: "前置在解冲突") : nil
    }

    func statusLine(workers: [TaskItem] = []) -> StatusLine {
        if archived { return StatusLine(mark: nil, words: [StatusWord(text: "已归档")], brief: []) }
        let mark = mark(workers: workers)
        let settled = status == .failed || status == .canceled ? status.label : stage?.label ?? status.label
        let tone: Tone = mark == .attention ? .ask : mark == .error || mark == .stalled ? .bad : .plain
        var own = StatusWord(text: phrase(mark, workers: workers) ?? settled, tone: tone)
        var more: [StatusWord] = []
        if let conflict = conflictWord {
            if conflict.text == own.text { own.tone = conflict.tone } else { more.append(conflict) }
        }
        if hasPendingAcceptCommit { more.append(StatusWord(text: "待提交", tone: .ask)) }
        // 「等你答复」盖住了验证没过：不补这一句，答完就以为没事了。
        if mark == .attention && stage == .verifyFailed { more.append(StatusWord(text: "验证没过", tone: .bad)) }
        let failed = workers.count { !$0.archived && $0.question == nil && $0.stage == .verifyFailed }
        if failed > 0 { more.append(StatusWord(text: "\(failed) 人验证没过", tone: .bad)) }
        let selfEvident = mark == nil || mark == .pending || mark == .active || (mark == .unaccepted && own.tone == .plain)
        return StatusLine(mark: mark, words: [own] + more, brief: selfEvident ? more : [own] + more)
    }

    // MARK: 此刻能按的那一个动作

    enum Move: Equatable, Sendable {
        case run(String), retry, stop
        var label: String {
            switch self {
            case .run(let label): label
            case .retry: "重试"
            case .stop: "停止"
            }
        }
    }

    var move: Move? {
        if archived || !canContinueHere { return nil }
        switch status {
        case .running, .queued: return .stop
        case .backlog, .canceled: return .run("运行")
        // 提问只能靠答复续上，给「继续」会让人以为能跳过去。
        case .paused: return question == nil ? .run("继续") : nil
        case .failed: return .retry
        default: return nil
        }
    }

    /// 团队、讨论这两种已经停用的老任务，手机上只看不接着跑。
    var canContinueHere: Bool { mode == .single && parentId == nil }

    enum AnswerWait: Sendable { case ready, settling, archived }
    var answerWait: AnswerWait { archived ? .archived : status == .running || status == .queued ? .settling : .ready }
}
