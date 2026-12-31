import Foundation

/// 任务页上的一轮审查。审查记在两处：一场场派出去的（现在的任务都走这里），和更早那种一轮一轮的验证；两处并成一列。
/// 规则和怎么说同 mobile/src/lib/reviewRounds.ts，由 ios/scripts/samples.mjs 拿那一份算出答案来对。
struct ReviewRound: Sendable, Hashable, Identifiable {
    enum Verdict: String, Sendable { case running, passed, failed, none }
    /// 轮号每场从 1 数起，单凭它认不出是哪一轮。
    var id: String
    /// 哪一场派审；nil = 更早那种验证。截图照它去取。
    var runId: String?
    var round: Int
    var title: String
    var reviewer: String?
    var verdict: Verdict
    var label: String
    var report: String
    /// 报告还没有时说的那一句。
    var missing: String
    /// 没给出结论时执行器自己说的那句。
    var said: String?
    var screenshots: [String]
    /// 过了保留期、已经删掉的截图有几张。
    var expired = 0
    /// 最近派出去的那一场里最后一轮；没有就是最后一条。
    var newest = false

    /// 旧的在前；合并之后对着成果再审的那几轮排在最后。
    static func shown(older: OlderReviews?, runs: ReviewRuns?) -> [ReviewRound] {
        let runs = (runs?.reviews ?? []).enumerated().sorted { ($0.element.createdAt, $0.offset) < ($1.element.createdAt, $1.offset) }.map(\.element)
        let ordered = runs.filter { $0.mergeCommit == nil } + runs.filter { $0.mergeCommit != nil }
        var rounds = (older?.rounds ?? []).map(\.shown) + ordered.flatMap { run in run.rounds.map { $0.shown(in: run) } }
        // 合并之后又接着干、再派一场：最近的是它，不是排在最后的那张合并结果。
        let latest = runs.last { !$0.rounds.isEmpty }.flatMap { run in rounds.lastIndex { $0.runId == run.id } } ?? rounds.indices.last
        if let latest { rounds[latest].newest = true }
        return rounds
    }
}

/// `GET /tasks/:id/review`。
struct OlderReviews: Decodable, Sendable {
    struct Round: Decodable, Sendable {
        var round: Int
        var place: String
        var status: TaskStatus
        var conclusion: String?
        var report: String
        var screenshots: [String]

        enum CodingKeys: String, CodingKey {
            case round, conclusion, screenshots
            case place = "where", status = "reviewTaskStatus", report = "reportMarkdown"
        }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            round = try c.decode(Int.self, forKey: .round)
            place = c.maybe(.place) ?? ""
            status = c.maybe(.status) ?? .unknown
            conclusion = c.maybe(.conclusion)
            report = c.maybe(.report) ?? ""
            screenshots = c.maybe(.screenshots) ?? []
        }

        var shown: ReviewRound {
            let verdict: ReviewRound.Verdict = switch conclusion {
            case "verified": .passed
            case "verify_failed": .failed
            default: [.backlog, .queued, .running, .paused].contains(status) ? .running : .none
            }
            let label = switch verdict {
            case .passed: "已通过"
            case .failed: "未通过"
            case .running: "审查中"
            case .none: "无结论"
            }
            return ReviewRound(
                id: "\(round)-\(place)", round: round, title: "第 \(round) 轮审查", verdict: verdict, label: label, report: report,
                missing: verdict == .running ? "还在审，报告写完会出现在这里。" : "这一轮没有留下报告。", screenshots: screenshots)
        }
    }

    var rounds: [Round]
    enum CodingKeys: CodingKey { case rounds }
    init(from decoder: Decoder) throws { rounds = try decoder.container(keyedBy: CodingKeys.self).list(.rounds) }
}

/// `GET /tasks/:id/free-workflow` 里手机用得到的那一部分；派审、预约、修复的应答也是它。
struct ReviewRuns: Decodable, Sendable, Equatable {
    struct Run: Decodable, Sendable, Equatable {
        var id: String
        var status: String
        var currentRound: Int
        var retryLimit: Int
        var reviewer: String?
        /// 对着合并之后的成果审的；nil = 对着任务工作区审的。
        var mergeCommit: String?
        var createdAt: String
        var rounds: [Round]

        private struct Target: Decodable { var kind: String; var mergeCommit: String? }
        enum CodingKeys: CodingKey { case id, status, currentRound, retryLimit, reviewerName, target, createdAt, rounds }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            id = try c.decode(String.self, forKey: .id)
            status = c.maybe(.status) ?? ""
            currentRound = c.maybe(.currentRound) ?? 0
            retryLimit = c.maybe(.retryLimit) ?? 0
            reviewer = c.maybe(.reviewerName, as: String.self).flatMap { $0.isEmpty ? nil : $0 }
            let target = c.maybe(.target, as: Target.self)
            mergeCommit = target?.kind == "accepted_merge" ? target?.mergeCommit ?? "" : nil
            createdAt = c.maybe(.createdAt) ?? ""
            rounds = c.list(.rounds)
        }

        func key(_ round: Int) -> String { "\(id):\(round)" }
    }

    struct Round: Decodable, Sendable, Equatable {
        var round: Int
        var status: String
        /// 审的是哪一版代码：提交号，和内容指纹。
        var commit: String?
        var fingerprint: String?
        /// 执行者驳回这一轮那一刻的内容指纹。
        var disputedFingerprint: String?
        var conclusion: String?
        var report: String
        var screenshots: [String]
        var expired: Int
        var dispute: Dispute?
        var noVerdict: NoVerdict?

        enum CodingKeys: String, CodingKey { case round, status, conclusion, screenshots, expiredScreenshots, dispute, noVerdict, disputedFingerprint, report = "reportMarkdown", commit = "reviewedCommit", fingerprint = "reviewedFingerprint" }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            round = try c.decode(Int.self, forKey: .round)
            status = c.maybe(.status) ?? ""
            commit = c.maybe(.commit)
            fingerprint = c.maybe(.fingerprint)
            disputedFingerprint = c.maybe(.disputedFingerprint)
            conclusion = c.maybe(.conclusion)
            report = c.maybe(.report) ?? ""
            screenshots = c.maybe(.screenshots) ?? []
            expired = c.maybe(.expiredScreenshots, as: [String].self)?.count ?? 0
            dispute = c.maybe(.dispute)
            noVerdict = c.maybe(.noVerdict)
        }

        func shown(in run: Run) -> ReviewRound {
            let reviewing = status == "reviewing"
            let verdict: ReviewRound.Verdict = reviewing ? .running : conclusion == "verified" ? .passed : conclusion == "verify_failed" ? .failed : .none
            let label = switch verdict {
            case .running: "审查中"
            case .passed: "已通过"
            case .failed: "未通过" + (dispute.map { " · \($0.word)" } ?? "")
            case .none: noVerdict?.head ?? "异常"
            }
            let missing = reviewing ? "还在审，报告写完会出现在这里。" : (noVerdict.map { "这一轮\($0.head)：\($0.reason)，" } ?? "") + "报告尚未生成。"
            return ReviewRound(
                id: run.key(round), runId: run.id, round: round, title: run.mergeCommit.map { "合并结果审查 · \($0.prefix(8))" } ?? "第 \(round) 轮审查",
                reviewer: run.reviewer, verdict: verdict, label: label, report: report, missing: missing,
                said: reviewing ? nil : noVerdict?.said.flatMap { $0.isEmpty ? nil : "执行器的原话：「\($0)」" }, screenshots: screenshots, expired: expired)
        }
    }

    /// 执行者对这一轮意见的驳回走到了哪一步。
    struct Dispute: Decodable, Sendable, Equatable {
        var word: String
        var resolution: String?
        /// 还等着人裁定。
        var open: Bool

        private struct Debate: Decodable { var status: String }
        enum CodingKeys: CodingKey { case resolution, supersededAt, debates, reason, deferReason }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            func has(_ key: CodingKeys) -> Bool { c.maybe(key, as: String.self)?.isEmpty == false }
            resolution = c.maybe(.resolution)
            open = !has(.resolution) && !has(.supersededAt)
            word = switch resolution {
            case "withdrawn": "意见已作废"
            case "deferred": "已转独立任务"
            case "upheld": "驳回未获支持"
            default:
                has(.supersededAt) ? "已被新一轮取代"
                    : c.list(.debates, of: Debate.self).last?.status == "running" ? "辩论中"
                    // 只说「不该在这儿修」、一条都没驳：他认为报告是对的。
                    : has(.deferReason) && !has(.reason) ? "执行者提出越界" : "执行者已驳回"
            }
        }
    }

    struct NoVerdict: Decodable, Sendable, Equatable {
        var kind: String
        var reason: String
        var said: String?
        var head: String { kind == "interrupted" ? "中断" : "没上报结论" }
    }

    /// 约着的那一场；没约过是 `armed == false`。
    struct Reservation: Decodable, Sendable, Equatable {
        var armed = false
        var reviewerId: String?
        var check: ReviewOrder.Check?
        var retryLimit: Int?
        var note: String?
        var runner: ReviewOrder.Runner?
        /// 自动复审排着的下一轮，不是人手动约的。
        var followsUp = false

        init() {}
        enum CodingKeys: String, CodingKey { case armed, reviewerId, retryLimit, note, runId, check = "checkMode", runner = "override" }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            armed = c.flag(.armed)
            reviewerId = c.maybe(.reviewerId)
            check = c.maybe(.check)
            retryLimit = c.maybe(.retryLimit)
            note = c.maybe(.note)
            runner = c.maybe(.runner)
            followsUp = c.maybe(.runId, as: String.self)?.isEmpty == false
        }
    }

    /// 新的在前。
    var reviews: [Run]
    var reviewerId: String?
    var reservation: Reservation
    /// 约着的（或空着的）那个位置是哪一版，存一次、清一次都换。
    var version: String?
    /// 工作区此刻是哪一版；读不到是 nil。
    var head: String?
    var dirty: Bool?
    var fingerprint: String?
    /// 顾问摆了一道题，等人选。
    var asking: Bool

    private struct Advice: Decodable { var status: String; var question: Asked?; struct Asked: Decodable {} }
    enum CodingKeys: String, CodingKey {
        case reviews, advices, reviewerId = "selectedReviewerId", reservation = "reviewReservation", version = "reviewReservationVersion", head = "workspaceHead", dirty = "workspaceDirty", fingerprint = "workspaceFingerprint"
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        reviews = c.list(.reviews)
        reviewerId = c.maybe(.reviewerId)
        reservation = c.maybe(.reservation) ?? Reservation()
        version = c.maybe(.version)
        head = c.maybe(.head)
        dirty = c.maybe(.dirty)
        fingerprint = c.maybe(.fingerprint)
        asking = c.list(.advices, of: Advice.self).contains { $0.status == "awaiting_user" && $0.question != nil }
    }
}
