import Foundation

/// 任务页上审查那两颗键此刻的样子：派审查（或预约）和按意见修复。判据同 web/src/free-workflow/reviewEntry.ts，由
/// ios/scripts/samples.mjs 拿那一份算出答案来对。
struct ReviewEntry: Equatable, Sendable {
    var label: String
    /// 任务后面还会再动：现在派的是「跑完再审」。
    var reserves: Bool
    /// 约着一场。
    var armed: Bool
    /// 正在审、已经验收的，看得到、点不动。
    var enabled: Bool
    /// 能「按意见修复」的是哪一轮（`ReviewRound.id`）；nil = 此刻没有。
    var repair: String?

    /// nil = 这条任务没有这个入口：不是自由工作流的、归档了的、接力出去的。
    init?(_ task: TaskItem, hold: TaskHold, runs: ReviewRuns?) {
        guard task.workflowMode == "free", task.canContinueHere, !hold.isReview, !task.archived, !task.isHandedOut else { return nil }
        // 合并之后对着成果审的那几场是另一条线，不算在内。
        let mine = (runs?.reviews ?? []).filter { $0.mergeCommit == nil }
        let latest = mine.first, reviewing = mine.first { $0.status == "reviewing" }
        let busy = task.status == .running || task.status == .queued
        let waiting = task.question != nil || hold.atCheckpoint
        let fresh = latest.flatMap { run in runs.map { run.isFresh(in: $0) } } ?? nil

        reserves = busy || waiting || task.status == .backlog
        armed = runs?.reservation.armed ?? false
        enabled = !task.isAccepted && reviewing == nil
        label = if let reviewing { "审查中 \(reviewing.currentRound)/\(reviewing.retryLimit + 1)" }
            else if reserves { armed ? "调整预约审查" : "预约审查" }
            else if latest?.hasVerdict == true, fresh == false { "审查新改动" }
            else if let latest { latest.status == "stopped" ? "直接再审" : "再审" }
            else { "派审查" }
        // 等裁定的、定了不在这里改的、顾问的题摆着的，都轮不到它；意见对不对得上现在的代码说不准，也不给。
        if let latest, let runs, latest.status == "stopped", fresh == true, !runs.asking, !task.isAccepted, !reserves,
           !mine.contains(where: { $0.rounds.contains { $0.dispute?.open == true } }), !["withdrawn", "deferred"].contains(latest.concluded?.dispute?.resolution) {
            repair = latest.key(latest.currentRound)
        }
    }
}

/// 只有单取一条任务时才看的那两样。
struct TaskHold: Decodable, Sendable, Equatable {
    /// 停在检查点，等着续跑。
    var atCheckpoint = false
    /// 更早那种专门用来审别的任务的任务。
    var isReview = false

    init() {}
    enum CodingKeys: CodingKey { case resumePrompt, reviewOf }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        atCheckpoint = c.maybe(.resumePrompt, as: String.self)?.isEmpty == false
        isReview = c.maybe(.reviewOf, as: String.self)?.isEmpty == false
    }
}

extension ReviewRuns.Run {
    var hasVerdict: Bool { status == "passed" || status == "stopped" }
    /// 最近有结论的那一轮。
    var concluded: ReviewRuns.Round? { rounds.last { $0.conclusion?.isEmpty == false } }

    /// 结论对不对得上现在的代码；nil = 说不准。只认最近那一轮自己记下的版本，不借更早的。
    fileprivate func isFresh(in now: ReviewRuns) -> Bool? {
        guard hasVerdict, let round = concluded else { return nil }
        func said(_ text: String?) -> String? { text?.isEmpty == false ? text : nil }
        // 裁定成「不在这里改」以后，驳回之前改的那部分没人审过。
        let stands = round.dispute?.resolution == nil || round.dispute?.resolution == "upheld"
        let anchors = [round.fingerprint, stands ? round.disputedFingerprint : nil].compactMap(said)
        guard anchors.isEmpty else {
            guard let here = said(now.fingerprint) else { return nil }
            let known = anchors.filter { $0 != "unknown" }
            return known.contains(here) ? true : known.isEmpty ? nil : false
        }
        guard let commit = said(round.commit), let head = said(now.head), let dirty = now.dirty else { return nil }
        return commit == head && !dirty
    }
}

// MARK: - 派一场

struct Reviewer: Decodable, Sendable, Hashable, Identifiable {
    var id: String
    var name: String
}

/// 派一场（或约一场）审查时填的那几样，形状同 shared/src/free-workflow.ts 的 `FreeReviewDispatchInput`。
struct ReviewOrder: Encodable, Equatable, Sendable {
    enum Check: String, TolerantEnum, CaseIterable {
        case logic, syntax
        static let fallback = Check.logic
        var label: String { self == .logic ? "逻辑检查" : "只做语法检查" }
    }

    /// 只有这一次换谁来跑。手机上不改它，约着的那一场有就带着。
    struct Runner: Codable, Hashable, Sendable {
        var agentType: String
        var executorId: String?
        var model: String?
        var reasoningEffort: String?

        var label: String { [agentType, model, reasoningEffort.map(Effort.label)].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ") }
    }

    static let maxRetries = 20

    var reviewerId: String
    var check = Check.logic
    var retryLimit = 1
    var note = ""
    private var kept: Kept?
    private struct Kept: Equatable { var reviewerId: String; var runner: Runner }

    /// 换执行器是相对那位审查者说的：换了人就不算了，换回来还在。
    var runner: Runner? { kept.flatMap { $0.reviewerId == reviewerId ? $0.runner : nil } }

    /// 打开时先填好的：约着就照约的那份，不然是上次那位、逻辑检查、自动复审 1 轮。一位审查者都没有是 nil。
    init?(_ runs: ReviewRuns?, reviewers: [Reviewer]) {
        guard let first = reviewers.first else { return nil }
        let reserved = runs?.reservation
        reviewerId = runs?.reviewerId.flatMap { id in reviewers.first { $0.id == id }?.id } ?? first.id
        if let check = reserved?.check { self.check = check }
        if let limit = reserved?.retryLimit { retryLimit = min(Self.maxRetries, max(0, limit)) }
        note = reserved?.note ?? ""
        if let runner = reserved?.runner { kept = Kept(reviewerId: reserved?.reviewerId ?? reviewerId, runner: runner) }
    }

    /// 约着的就是这一份。
    func matches(_ reserved: ReviewRuns.Reservation) -> Bool {
        reserved.armed && !reserved.followsUp && reserved.reviewerId == reviewerId && reserved.check == check && reserved.retryLimit == retryLimit
            && (reserved.note ?? "") == note.trimmed && reserved.runner == runner
    }

    enum CodingKeys: String, CodingKey { case reviewerId, retryLimit, note, check = "checkMode", runner = "override" }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(reviewerId, forKey: .reviewerId)
        try c.encode(check, forKey: .check)
        try c.encode(retryLimit, forKey: .retryLimit)
        try c.encode(note.trimmed, forKey: .note)
        try c.encodeIfPresent(runner, forKey: .runner)
    }
}
