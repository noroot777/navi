import Foundation

/// Bot 对话里不是人说的那几样：派出的任务回来了、定时到点了、上下文切了一刀。规则同 web/src/bot/botFeedParts.tsx。
enum BotInput: Equatable, Sendable {
    struct Report: Equatable, Sendable { var kind: String; var task: String }

    case wake([Report], at: Date?)
    case errand(String, at: Date?)
    case cut(String)

    static let wakeLine = "派出的任务有了结果"

    init?(_ segment: Transcript.Segment, _ at: Date?) {
        if let cut = segment.cut { self = .cut(cut.label) }
        else if segment.kind != .user { return nil }
        else if let scheduled = segment.scheduledAt { self = .errand(Self.errand(segment.text), at: Instant.parse(scheduled) ?? at) }
        else if let reports = Self.reports(segment.text) { self = .wake(reports, at: at) }
        else { return nil }
    }

    /// 定时送来的那一段里真正要做的事。
    static func errand(_ text: String) -> String {
        let label = "要做的事："
        return (text.range(of: label, options: .backwards).map { String(text[$0.upperBound...]) } ?? text).trimmed
    }

    static func reports(_ text: String) -> [Report]? {
        guard text.hasPrefix("【\(wakeLine)】") else { return nil }
        return Transcript.lines(text).compactMap { line in
            line.trimmed.prefixMatch(of: /· (完成了但验证没过|完成|失败|提问|审查结论)：.*?任务 ([A-Za-z0-9_-]{1,64})）/).map { Report(kind: String($0.1), task: String($0.2)) }
        }
    }
}

/// 话里提到一条任务的写法 `[[task:<任务 id>]]`，同 shared/src/bot.ts 的 splitBotTaskRefs。
enum TaskRef {
    static let scheme = "navi-task"

    static func link(_ id: String) -> URL { URL(string: "\(scheme):\(id)")! }
    static func id(_ link: URL?) -> String? {
        guard let link, link.scheme == scheme else { return nil }
        return String(link.absoluteString.dropFirst(scheme.count + 1))
    }

    static func ids(_ text: String) -> [String] { text.matches(of: /\[\[task:([A-Za-z0-9_-]{1,64})\]\]/).map { String($0.1) } }

    /// 换成人读得懂的：拷走、选字的时候用。
    static func spoken(_ text: String, title: (String) -> String?) -> String {
        text.replacing(/\[\[task:([A-Za-z0-9_-]{1,64})\]\]/) { "「\(title(String($0.1)) ?? "任务")」" }
    }
}

/// 发给 Bot 的话里 `@` 的执行器：不是来答这一句的人，是这句话派出去的任务交给谁。电脑上是从候选里挑，挑完话里就没有它了；
/// 手打的照着认：`@` 在开头或者跟在空白后面，后面正好是一个登记过的执行器。`@src/a.ts` 这类路径不算。
struct BotMention: Equatable {
    var agent: String?
    var text: String

    /// 有没有可能点了名：有才值得去问登记了哪几个。
    static func suspects(_ text: String) -> Bool { !found(text).isEmpty }

    /// 点了好几个，最后那个算数。没登记的留在话里，当普通的字。
    init(_ text: String, types: [String]) {
        self.text = ""
        var rest = text.startIndex
        for one in Self.found(text) {
            guard let type = types.first(where: { $0.caseInsensitiveCompare(one.name) == .orderedSame }) else { continue }
            self.text += text[rest..<one.range.lowerBound]
            rest = one.range.upperBound
            agent = type
        }
        self.text += text[rest...]
        if agent != nil { self.text = self.text.trimmed }
    }

    /// 连着后面那个空格、逗号一起。
    private static func found(_ text: String) -> [(range: Range<String.Index>, name: Substring)] {
        text.matches(of: /@([A-Za-z0-9_-]+)(?:[，,、：:]\s*|[ \t]+)?/).compactMap { match in
            let from = match.range.lowerBound, rest = text[match.1.endIndex...]
            guard from == text.startIndex || text[text.index(before: from)].isWhitespace else { return nil }
            if let next = rest.first, "./\\@".contains(next), rest.dropFirst().first?.isWhitespace == false { return nil }
            return (match.range, match.1)
        }
    }
}
