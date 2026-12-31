import SwiftUI

/// 智能体写的 Markdown。认不出的写法一律当普通文字，不丢字。
enum Markdown {
    indirect enum Block: Equatable, Sendable {
        case heading(Int, AttributedString)
        case paragraph(AttributedString)
        case code(String)
        case list([Item])
        case quote([Block])
        case table(head: [AttributedString], rows: [[AttributedString]])
        case rule
        /// 单独成一段的一条任务。
        case task(String)
    }

    struct Item: Equatable, Sendable {
        var marker: String
        var blocks: [Block]
    }

    /// `tasks`：话里提到的任务（`TaskRef`）也认，只有 Bot 这么写。
    static func parse(_ source: String, tasks: Bool = false) -> [Block] {
        blocks(Transcript.lines(source).map { $0.hasSuffix("\r") ? String($0.dropLast()) : String($0).replacing("\t", with: "    ") }, tasks, depth: 0)
    }

    private static func blocks(_ lines: [String], _ tasks: Bool, depth: Int) -> [Block] {
        var out: [Block] = []
        var paragraph: [String] = []
        var i = 0
        func inline(_ text: String) -> AttributedString { Self.inline(text, tasks: tasks) }
        func flush() {
            let alone = tasks ? paragraph.compactMap { $0.trimmed.wholeMatch(of: /\[\[task:([A-Za-z0-9_-]{1,64})\]\]/).map { String($0.1) } } : []
            if !paragraph.isEmpty, alone.count == paragraph.count { out += alone.map { .task($0) } }
            else if !paragraph.isEmpty { out.append(.paragraph(inline(paragraph.joined(separator: "\n")))) }
            paragraph = []
        }
        // 套得太深就不再往里拆，照原样当文字。
        guard depth < 8 else { return [.paragraph(inline(lines.joined(separator: "\n")))] }
        while i < lines.count {
            let line = lines[i]
            let indent = line.prefix { $0 == " " }.count
            let body = line.dropFirst(indent)
            if body.isEmpty { flush(); i += 1; continue }
            if let fence = fence(body) {
                flush()
                i += 1
                var code: [Substring] = []
                while i < lines.count, !closes(lines[i], fence) {
                    code.append(lines[i].dropFirst(min(indent, lines[i].prefix { $0 == " " }.count)))
                    i += 1
                }
                i += 1
                out.append(.code(code.joined(separator: "\n")))
                continue
            }
            if i + 1 < lines.count, body.contains("|"), isTableRule(lines[i + 1]) {
                let head = cells(line)
                if head.count == cells(lines[i + 1]).count {
                    flush()
                    i += 2
                    var rows: [[AttributedString]] = []
                    while i < lines.count, lines[i].contains("|") {
                        let row = cells(lines[i])
                        rows.append(head.indices.map { $0 < row.count ? inline(row[$0]) : AttributedString() })
                        i += 1
                    }
                    out.append(.table(head: head.map(inline), rows: rows))
                    continue
                }
            }
            let hashes = body.prefix { $0 == "#" }.count
            if (1...6).contains(hashes), body.dropFirst(hashes).hasPrefix(" ") {
                flush()
                out.append(.heading(hashes, inline(body.dropFirst(hashes).trimmed)))
                i += 1
                continue
            }
            if isRule(body) { flush(); out.append(.rule); i += 1; continue }
            if body.hasPrefix(">") {
                flush()
                var quoted: [String] = []
                while i < lines.count, let inner = unquote(lines[i]) { quoted.append(inner); i += 1 }
                out.append(.quote(blocks(quoted, tasks, depth: depth + 1)))
                continue
            }
            if marker(line) != nil {
                flush()
                var items: [Item] = []
                while i < lines.count, let mark = marker(lines[i]), mark.indent < indent + 2 {
                    var content = [String(lines[i].dropFirst(mark.width))]
                    i += 1
                    while i < lines.count {
                        let next = lines[i], depthIn = next.prefix { $0 == " " }.count
                        if next.trimmed.isEmpty {
                            // 空行后面还缩着的才算这一项的。
                            guard let after = lines[i...].first(where: { !$0.trimmed.isEmpty }), after.prefix(while: { $0 == " " }).count >= mark.indent + 2 else { break }
                            content.append("")
                        } else if depthIn >= mark.indent + 2 { content.append(String(next.dropFirst(min(depthIn, mark.width)))) }
                        else if marker(next) == nil, !content.last!.trimmed.isEmpty, startsParagraph(next) { content.append(next.trimmed) }
                        else { break }
                        i += 1
                    }
                    items.append(Item(marker: mark.text, blocks: blocks(content, tasks, depth: depth + 1)))
                    // 项与项之间空一行，还是同一个列表。
                    if i < lines.count, lines[i].trimmed.isEmpty, let after = lines[i...].firstIndex(where: { !$0.trimmed.isEmpty }),
                       let more = marker(lines[after]), more.ordered == mark.ordered, more.indent < indent + 2 { i = after }
                }
                out.append(.list(items))
                continue
            }
            paragraph.append(indent > 0 && paragraph.isEmpty ? String(body) : line)
            i += 1
        }
        flush()
        return out
    }

    private static func fence(_ body: Substring) -> (mark: Character, count: Int)? {
        guard let mark = body.first, mark == "`" || mark == "~" else { return nil }
        let count = body.prefix { $0 == mark }.count
        guard count >= 3, mark == "~" || !body.dropFirst(count).contains("`") else { return nil }
        return (mark, count)
    }

    private static func closes(_ line: String, _ fence: (mark: Character, count: Int)) -> Bool {
        let body = line.trimmed
        return body.count >= fence.count && body.allSatisfy { $0 == fence.mark }
    }

    private static func isRule(_ body: some StringProtocol) -> Bool {
        let marks = body.filter { $0 != " " }
        return marks.count >= 3 && (marks.allSatisfy { $0 == "-" } || marks.allSatisfy { $0 == "*" } || marks.allSatisfy { $0 == "_" })
    }

    private static func unquote(_ line: String) -> String? {
        let body = line.drop { $0 == " " }
        guard body.hasPrefix(">") else { return nil }
        return String(body.dropFirst(body.hasPrefix("> ") ? 2 : 1))
    }

    private static func marker(_ line: String) -> (indent: Int, width: Int, text: String, ordered: Bool)? {
        let indent = line.prefix { $0 == " " }.count
        let body = line.dropFirst(indent)
        if let first = body.first, "-*+".contains(first), body.dropFirst().hasPrefix(" "), !isRule(body) {
            return (indent, indent + 2, "•", false)
        }
        let digits = body.prefix { $0.isASCII && $0.isNumber }
        guard (1...9).contains(digits.count), let dot = body.dropFirst(digits.count).first, dot == "." || dot == ")",
              body.dropFirst(digits.count + 1).hasPrefix(" ") else { return nil }
        return (indent, indent + digits.count + 2, "\(digits).", true)
    }

    private static func startsParagraph(_ line: String) -> Bool {
        let body = line.drop { $0 == " " }
        return !body.hasPrefix("#") && !body.hasPrefix(">") && !body.hasPrefix("|") && fence(body) == nil && !isRule(body)
    }

    private static func isTableRule(_ line: String) -> Bool {
        line.contains("-") && line.allSatisfy { "|-: ".contains($0) } && cells(line).allSatisfy { $0.contains("-") }
    }

    /// 表格的一行拆成格子；`\|` 和行内代码里的竖线不算分隔。
    private static func cells(_ line: String) -> [String] {
        var out = [""]
        var escaped = false, code = false
        for ch in line.trimmed {
            if escaped { out[out.count - 1] += ch == "|" ? "|" : "\\\(ch)"; escaped = false; continue }
            if ch == "\\" { escaped = true; continue }
            if ch == "`" { code.toggle() }
            if ch == "|" && !code { out.append("") } else { out[out.count - 1].append(ch) }
        }
        if escaped { out[out.count - 1] += "\\" }
        if out.count > 1, out[0].trimmed.isEmpty { out.removeFirst() }
        if out.count > 1, out[out.count - 1].trimmed.isEmpty { out.removeLast() }
        return out.map(\.trimmed)
    }

    // MARK: 行内

    /// 不用系统的 Markdown 解析：它照英文的规则认加粗的边界，`**“这样”**写` 会把星号原样露出来。
    static func inline(_ text: String, tasks: Bool = false) -> AttributedString {
        var out = AttributedString()
        append(Array(text), [], nil, tasks, to: &out)
        return out
    }

    private static func append(_ s: [Character], _ intent: InlinePresentationIntent, _ link: URL?, _ tasks: Bool, to out: inout AttributedString) {
        var plain = ""
        var i = 0
        func put(_ text: String, _ intent: InlinePresentationIntent, _ link: URL?) {
            guard !text.isEmpty else { return }
            var piece = AttributedString(text)
            if !intent.isEmpty { piece.inlinePresentationIntent = intent }
            if let link { piece.link = link; piece.underlineStyle = .single }
            out += piece
        }
        func flush() { put(plain, intent, link); plain = "" }

        while i < s.count {
            let ch = s[i]
            if ch == "\\", i + 1 < s.count, s[i + 1].isASCII, s[i + 1].isPunctuation || s[i + 1].isSymbol { plain.append(s[i + 1]); i += 2; continue }
            if ch == "`" {
                let ticks = run(s, i)
                if let end = closing(s, from: i + ticks, mark: "`", count: ticks, exact: true) {
                    flush()
                    let code = String(s[(i + ticks)..<end])
                    put(code.hasPrefix(" ") && code.hasSuffix(" ") && !code.trimmed.isEmpty ? String(code.dropFirst().dropLast()) : code, intent.union(.code), link)
                    i = end + ticks
                } else { plain += String(repeating: "`", count: ticks); i += ticks }
                continue
            }
            if ch == "*" || ch == "_" || ch == "~" {
                let count = min(run(s, i), ch == "~" ? 2 : 3)
                let word = ch == "_" && i > 0 && (s[i - 1].isLetter || s[i - 1].isNumber)
                if !word, ch != "~" || count == 2, i + count < s.count, !s[i + count].isWhitespace,
                   let end = closing(s, from: i + count, mark: ch, count: count, exact: false), end > i + count {
                    flush()
                    let more: InlinePresentationIntent = ch == "~" ? .strikethrough : count == 3 ? [.stronglyEmphasized, .emphasized] : count == 2 ? .stronglyEmphasized : .emphasized
                    append(Array(s[(i + count)..<end]), intent.union(more), link, tasks, to: &out)
                    i = end + count
                } else { plain += String(repeating: ch, count: count); i += count }
                continue
            }
            if tasks, link == nil, ch == "[", let found = task(s, i) {
                flush()
                put("任务", intent, TaskRef.link(found.id))
                i = found.end
                continue
            }
            let image = ch == "!" && i + 1 < s.count && s[i + 1] == "["
            if image || ch == "[", link == nil, let found = bracket(s, image ? i + 1 : i) {
                flush()
                // 本机路径在手机上点不开，只留文字。
                let target = web(found.target)
                if image, found.label.isEmpty { put(target?.absoluteString ?? "", intent, target) }
                else { append(found.label, intent, target, tasks, to: &out) }
                i = found.end
                continue
            }
            if link == nil, ch == "h" || ch == "<", let found = bareURL(s, ch == "<" ? i + 1 : i), ch != "<" || (found.end < s.count && s[found.end] == ">") {
                flush()
                put(found.url.absoluteString, intent, found.url)
                i = found.end + (ch == "<" ? 1 : 0)
                continue
            }
            plain.append(ch)
            i += 1
        }
        flush()
    }

    private static func run(_ s: [Character], _ from: Int) -> Int {
        var end = from
        while end < s.count, s[end] == s[from] { end += 1 }
        return end - from
    }

    private static func closing(_ s: [Character], from: Int, mark: Character, count: Int, exact: Bool) -> Int? {
        var i = from
        while i < s.count {
            if s[i] == "\\" && mark != "`" { i += 2; continue }
            if s[i] == "`" && mark != "`" {
                let ticks = run(s, i)
                i = (closing(s, from: i + ticks, mark: "`", count: ticks, exact: true) ?? i) + ticks
                continue
            }
            guard s[i] == mark else { i += 1; continue }
            let length = run(s, i)
            let open = !exact && i > from && s[i - 1].isWhitespace
            let after = i + length
            let inWord = mark == "_" && after < s.count && (s[after].isLetter || s[after].isNumber)
            if exact ? length == count : length == count && !open && !inWord { return i }
            // `**粗 *斜***`：外层认靠后的那几个。
            if !exact, length > count, !open, !inWord { return after - count }
            i = after
        }
        return nil
    }

    private static func bracket(_ s: [Character], _ from: Int) -> (label: [Character], target: String, end: Int)? {
        var depth = 0
        var i = from
        while i < s.count {
            if s[i] == "\\" { i += 2; continue }
            if s[i] == "\n" && i + 1 < s.count && s[i + 1] == "\n" { return nil }
            if s[i] == "[" { depth += 1 }
            if s[i] == "]" { depth -= 1; if depth == 0 { break } }
            i += 1
        }
        guard i + 1 < s.count, s[i + 1] == "(" else { return nil }
        var end = i + 2
        var nested = 0
        while end < s.count, nested > 0 || s[end] != ")" {
            if s[end] == "\n" { return nil }
            if s[end] == "(" { nested += 1 } else if s[end] == ")" { nested -= 1 }
            end += 1
        }
        guard end < s.count else { return nil }
        return (Array(s[(from + 1)..<i]), String(s[(i + 2)..<end]), end + 1)
    }

    private static func task(_ s: [Character], _ from: Int) -> (id: String, end: Int)? {
        guard s[from...].starts(with: "[[task:"), let end = s[from...].firstIndex(of: "]"), let id = TaskRef.ids(String(s[from..<min(end + 2, s.count)])).first else { return nil }
        return (id, end + 2)
    }

    private static func web(_ target: String) -> URL? {
        let raw = target.trimmed.split(separator: " ").first.map(String.init) ?? ""
        let full = raw.hasPrefix("//") && raw.count > 2 ? "https:\(raw)" : raw.trimmingCharacters(in: CharacterSet(charactersIn: "<>"))
        guard let url = URL(string: full), let scheme = url.scheme?.lowercased(), ["http", "https", "mailto"].contains(scheme) else { return nil }
        return url
    }

    private static func bareURL(_ s: [Character], _ from: Int) -> (url: URL, end: Int)? {
        guard from < s.count, s[from] == "h", String(s[from..<min(from + 8, s.count)]).prefixMatch(of: /https?:\/\//) != nil else { return nil }
        var end = from
        // 网址只认 ASCII：中文里后面多半直接接着字。
        while end < s.count, s[end].isASCII, !s[end].isWhitespace, !"<>\"`*|".contains(s[end]) { end += 1 }
        while end > from, ".,;:!?)]}'".contains(s[end - 1]) {
            if s[end - 1] == ")", s[from..<end].count(where: { $0 == "(" }) >= s[from..<end].count(where: { $0 == ")" }) { break }
            end -= 1
        }
        guard let url = URL(string: String(s[from..<end])), url.host != nil else { return nil }
        return (url, end)
    }
}
