import Foundation

/// 智能体说话中间做的那些事。归哪一回合、摆在哪儿、怎么说，全由电脑算好（server/src/task-process/outline.ts），
/// 手机照着摆，不自己翻译工具调用。
struct ProcessOutline: Equatable, Sendable {
    enum Tone: String, TolerantEnum { case error, notice, plain; static let fallback = plain }

    /// 正文里的一行。
    struct Line: Decodable, Equatable, Sendable {
        /// `fold` = 收成一块的过程，`now` = 还在跑的那一行，别的是第几步。
        var id: String
        /// 摆在正文第几个字之后，空白不算。
        var chars: Int
        var text: String
        var tone: Tone
        /// 此刻正在做的就是它。
        var live: Bool
        /// 它前面那截正文收在它里面。
        var folds: Bool
        /// 计划书的全文；它没有步骤可点开。
        var plan: String?
        /// 点开那几步此刻的版本，变了就是里面变了。
        var rev: String?

        enum CodingKeys: CodingKey { case id, chars, text, tone, live, folds, plan, rev }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            id = try c.decode(String.self, forKey: .id)
            chars = max(0, try c.decode(Int.self, forKey: .chars))
            text = try c.decode(String.self, forKey: .text)
            tone = c.maybe(.tone) ?? .plain
            live = c.flag(.live)
            folds = c.flag(.folds)
            plan = c.maybe(.plan)
            rev = c.maybe(.rev)
        }
    }

    /// 有执行过程的一回合。
    struct Turn: Decodable, Equatable, Sendable {
        var id: String
        var sessionId: String
        /// 会话原文里归它的那几段：正文，和并进来的哨兵叫醒。
        var segments: [Int]
        /// 一段正文都没有的，排在第几段后面；没有就是最前。
        var after: Int?
        var at: Date?
        var endedAt: Date?
        var lines: [Line]

        enum CodingKeys: CodingKey { case id, sessionId, segments, after, at, endedAt, lines }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            id = try c.decode(String.self, forKey: .id)
            sessionId = try c.decode(String.self, forKey: .sessionId)
            segments = try c.decode([Int].self, forKey: .segments)
            after = c.maybe(.after)
            at = c.date(.at)
            endedAt = c.date(.endedAt)
            lines = try c.decode([Line].self, forKey: .lines)
        }
    }

    /// 电脑只回跟手上那份不一样的：头 `keep` 个回合、再下一个回合的头 `lines` 行照旧。
    struct Reply: Decodable, Sendable {
        var cursor: String
        var keep: Int
        var lines: Int
        var turns: [Turn]
        var waiting: String?
        var texts: [String: String]?
    }

    var turns: [Turn] = []
    /// 等它开口的那一段写什么。
    var waiting: String?
    /// 收了尾的会话落盘的样子此刻是哪一版，按会话。
    var texts: [String: String]?
    var cursor: String?

    /// 接上新来的那一截；跟手上的接不起来就是 nil，下回整份重要。
    func taking(_ reply: Reply) -> ProcessOutline? {
        guard (0...turns.count).contains(reply.keep), reply.lines >= 0 else { return nil }
        var fresh = reply.turns
        if reply.lines > 0 {
            guard reply.keep < turns.count, turns[reply.keep].lines.count >= reply.lines, fresh.first?.id == turns[reply.keep].id else { return nil }
            fresh[0].lines = turns[reply.keep].lines.prefix(reply.lines) + fresh[0].lines
        }
        return ProcessOutline(turns: turns.prefix(reply.keep) + fresh, waiting: reply.waiting, texts: reply.texts, cursor: reply.cursor)
    }
}

/// 指着哪一回合的哪一行。
struct ProcessKey: Hashable, Sendable {
    var turn: String
    var line: String
}

/// 点开以后的一行：一步，或者收进过程里的一段话。
struct ProcessRow: Decodable, Equatable, Sendable {
    enum Content: Equatable, Sendable {
        case step(ProcessStep)
        case prose([Markdown.Block], source: String)
    }

    /// 两份里有一行同号，到这一行为止就一模一样。
    var id: String
    var content: Content

    private enum CodingKeys: CodingKey { case id, prose }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        if let prose: String = c.maybe(.prose) { content = .prose(Markdown.parse(prose), source: prose) }
        else { content = .step(try ProcessStep(from: decoder)) }
    }
}

struct ProcessStep: Decodable, Equatable, Sendable {
    enum Icon: String, TolerantEnum {
        case error, notice, compaction, thinking, read, search, edit, run, web, dispatch, wait, todo, other
        static let fallback = other
    }

    var icon: Icon
    var verb: String
    var object: String
    var tail: String
    var mono: Bool
    /// 还有话：参数，或者一行装不下的原文。
    var more: Bool

    enum CodingKeys: CodingKey { case icon, verb, object, tail, mono, more }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        icon = c.maybe(.icon) ?? .other
        verb = try c.decode(String.self, forKey: .verb)
        object = c.maybe(.object) ?? ""
        tail = c.maybe(.tail) ?? ""
        mono = c.flag(.mono)
        more = c.flag(.more)
    }
}

/// 一次给一页。
struct ProcessPage: Decodable, Sendable {
    var total: Int
    /// 这一页出自那一行的哪个版本。
    var rev: String
    /// 从第几步起。
    var from: Int
    var rows: [ProcessRow]
}

/// 一步的「字段 值」和原始参数。
struct ProcessDetail: Decodable, Equatable, Sendable {
    var fields: [[String]]
    var raw: String?
}
