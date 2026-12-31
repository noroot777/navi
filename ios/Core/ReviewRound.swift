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

    /// 旧的在前；合并之后对着成果再审的那几轮排在最后。
    static func shown(older: OlderReviews?, runs: ReviewRuns?) -> [ReviewRound] {
        let runs = (runs?.reviews ?? []).enumerated().sorted { ($0.element.createdAt, $0.offset) < ($1.element.createdAt, $1.offset) }.map(\.element)
        let ordered = runs.filter { $0.mergeCommit == nil } + runs.filter { $0.mergeCommit != nil }
        return (older?.rounds ?? []).map(\.shown) + ordered.flatMap { run in run.rounds.map { $0.shown(in: run) } }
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

/// `GET /tasks/:id/free-workflow` 里手机用得到的那一部分。
struct ReviewRuns: Decodable, Sendable {
    struct Run: Decodable, Sendable {
        var id: String
        var reviewer: String?
        /// 对着合并之后的成果审的；nil = 对着任务工作区审的。
        var mergeCommit: String?
        var createdAt: String
        var rounds: [Round]

        private struct Target: Decodable { var kind: String; var mergeCommit: String? }
        enum CodingKeys: CodingKey { case id, reviewerName, target, createdAt, rounds }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            id = try c.decode(String.self, forKey: .id)
            reviewer = c.maybe(.reviewerName, as: String.self).flatMap { $0.isEmpty ? nil : $0 }
            let target = c.maybe(.target, as: Target.self)
            mergeCommit = target?.kind == "accepted_merge" ? target?.mergeCommit ?? "" : nil
            createdAt = c.maybe(.createdAt) ?? ""
            rounds = c.list(.rounds)
        }
    }

    struct Round: Decodable, Sendable {
        var round: Int
        var status: String
        var conclusion: String?
        var report: String
        var screenshots: [String]
        var expired: Int
        var dispute: Dispute?
        var noVerdict: NoVerdict?

        enum CodingKeys: String, CodingKey { case round, status, conclusion, screenshots, expiredScreenshots, dispute, noVerdict, report = "reportMarkdown" }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            round = try c.decode(Int.self, forKey: .round)
            status = c.maybe(.status) ?? ""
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
                id: "\(run.id):\(round)", runId: run.id, round: round, title: run.mergeCommit.map { "合并结果审查 · \($0.prefix(8))" } ?? "第 \(round) 轮审查",
                reviewer: run.reviewer, verdict: verdict, label: label, report: report, missing: missing,
                said: reviewing ? nil : noVerdict?.said.flatMap { $0.isEmpty ? nil : "执行器的原话：「\($0)」" }, screenshots: screenshots, expired: expired)
        }
    }

    /// 执行者对这一轮意见的驳回走到了哪一步。
    struct Dispute: Decodable, Sendable {
        var word: String

        private struct Debate: Decodable { var status: String }
        enum CodingKeys: CodingKey { case resolution, supersededAt, debates, reason, deferReason }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            func has(_ key: CodingKeys) -> Bool { c.maybe(key, as: String.self)?.isEmpty == false }
            word = switch c.maybe(.resolution, as: String.self) {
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

    struct NoVerdict: Decodable, Sendable {
        var kind: String
        var reason: String
        var said: String?
        var head: String { kind == "interrupted" ? "中断" : "没上报结论" }
    }

    var reviews: [Run]
    enum CodingKeys: CodingKey { case reviews }
    init(from decoder: Decoder) throws { reviews = try decoder.container(keyedBy: CodingKeys.self).list(.reviews) }
}
