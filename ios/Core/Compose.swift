import Foundation

/// 答提问。几道题各自的答复分开交，拼成一段的那一份给不认得分开交的老电脑；形状同 shared/src/questions.ts。
struct Answer: Encodable, Equatable, Sendable {
    var answer: String
    var answers: [String]
    /// 答的是哪一问。看着旧题写的，到了那边题已经换了，就不会答到新题上。
    var questionKey: String

    init(_ task: TaskItem, _ answers: [String]) {
        self.answers = answers.map(\.trimmed)
        answer = Self.format(answers)
        questionKey = Self.key(question: task.question, options: task.questionOptions, items: task.questionItems)
    }

    static func format(_ answers: [String]) -> String {
        if answers.count == 1 { return answers[0].trimmed }
        return answers.enumerated().map { "\($0.offset + 1). \($0.element.trimmed.isEmpty ? "（未答）" : $0.element.trimmed)" }.joined(separator: "\n")
    }

    static func picked(_ option: String, in text: String) -> Bool { "\n\(text.trimmed)\n".contains("\n\(option)\n") }

    /// 勾上、去掉一条建议。占整行的才算它，手写的话里碰巧有这几个字不动。
    static func toggle(_ option: String, in text: String) -> String {
        let text = text.trimmed
        if picked(option, in: text) { return "\n\(text)\n".replacing("\n\(option)\n", with: "\n", maxReplacements: 1).trimmed }
        return text.isEmpty ? option : "\(text)\n\(option)"
    }

    /// 和那边 `JSON.stringify([question, options, items])` 一个字不差。
    static func key(question: String?, options: [String], items: [QuestionItem]) -> String {
        func quote(_ text: String) -> String {
            text.unicodeScalars.reduce(into: "\"") { out, ch in
                switch ch {
                case "\"": out += "\\\""
                case "\\": out += "\\\\"
                case "\n": out += "\\n"
                case "\r": out += "\\r"
                case "\t": out += "\\t"
                case "\u{8}": out += "\\b"
                case "\u{c}": out += "\\f"
                case _ where ch.value < 0x20: out += String(format: "\\u%04x", ch.value)
                default: out.unicodeScalars.append(ch)
                }
            } + "\""
        }
        func list(_ texts: [String]) -> String { "[\(texts.map(quote).joined(separator: ","))]" }
        let asked = items.map { "{\"question\":\(quote($0.question))\($0.options.map { ",\"options\":\(list($0))" } ?? "")}" }
        return "[\(quote(question ?? "")),\(list(options)),[\(asked.joined(separator: ","))]]"
    }
}

/// 末尾敲 `/` 时补技能名。斜杠要在开头，或跟在空白、标点后面，`a/b` 这类路径不打扰打字；口径同服务端与电脑端。
struct SlashQuery: Equatable {
    var token: String
    private var head: String

    init?(_ text: String) {
        guard let slash = text.lastIndex(of: "/"), !text[slash...].contains(where: \.isWhitespace) else { return nil }
        head = String(text[..<slash])
        if let before = head.last, before.isLetter || before.isNumber || "_./:-".contains(before) { return nil }
        token = text[text.index(after: slash)...].lowercased()
    }

    /// 整条消息以它开头。命令行自己的命令只有这时才生效。
    var leads: Bool { head.trimmed.isEmpty }

    func matches(_ skills: [Skill]) -> [Skill] {
        skills.filter { leads || !$0.native }.compactMap { skill -> (Skill, Int)? in
            let name = skill.command.lowercased().drop { $0 == "/" }
            if token.isEmpty { return (skill, 0) }
            return name.range(of: token).map { (skill, name.distance(from: name.startIndex, to: $0.lowerBound)) }
        }.enumerated().sorted { ($0.element.1, $0.offset) < ($1.element.1, $1.offset) }.map(\.element.0)
    }

    /// 只换掉末尾那一截，前面写好的原样留着。
    func apply(_ skill: Skill) -> String { "\(leads ? "" : head)\(skill.command) " }
}

/// 新建项目时仓库放哪儿。多人模式下普通成员只能放在自己的目录里，前缀是定死的。
enum ProjectPath {
    static func directory(for name: String) -> String { name.replacing(/[\\\/:*?"<>|]+/, with: "-").trimmed }

    static func prefix(_ home: String) -> String {
        let mark = home.contains("\\") ? "\\" : "/"
        var base = home[...]
        while let last = base.last, last == "/" || last == "\\" { base = base.dropLast() }
        return "\(base)\(mark)"
    }

    /// 目录名空着就当这次先不设目录：服务端不收目录根本身。
    static func full(home: String?, tail: String, free: String) -> String? {
        let path = home.map { tail.trimmed.isEmpty ? "" : prefix($0) + tail.trimmed } ?? free.trimmed
        return path.isEmpty ? nil : path
    }
}

/// 建好任务以后什么时候跑。
enum LaunchMode: String, CaseIterable, Identifiable, Sendable {
    case run, create, once, cron
    var id: String { rawValue }
    var label: String {
        switch self {
        case .run: "立即执行"
        case .create: "仅创建"
        case .once: "定时一次"
        case .cron: "定时循环"
        }
    }
    var button: String {
        switch self {
        case .run: "创建并执行"
        case .create: "创建任务"
        case .once, .cron: "创建并定时"
        }
    }
}
