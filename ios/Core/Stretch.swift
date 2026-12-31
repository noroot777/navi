import Foundation

/// 会话切成的一段段，每段大约半屏。画不画按段算：离得远的整段收走，只留它量出来的高度。
struct Stretch: Identifiable, Equatable, Sendable {
    var lines: [ConversationLine]
    /// 默认字号下大约多高，没画过之前先按它占地方。
    var guess: Double

    var id: String { lines[0].id }

    private static let full = 360.0

    /// 从头往后切，满了就断：后面再添多少句，前面的段都不变。
    static func cut(_ lines: [ConversationLine]) -> [Stretch] {
        var out: [Stretch] = []
        for line in lines {
            if let last = out.last, last.guess < full {
                out[out.count - 1].lines.append(line)
                out[out.count - 1].guess += line.guess
            } else { out.append(Stretch(lines: [line], guess: line.guess)) }
        }
        return out
    }
}

extension Stretch {
    /// 换成 `other` 以后高度还是这么高。正在说的那一长段每拉一次原文就长一截，段里早写完的那些字没变，不用重量。
    func stands(as other: Stretch) -> Bool { lines.elementsEqual(other.lines) { $0.stands(as: $1) } }
}

extension ConversationLine {
    fileprivate func stands(as other: ConversationLine) -> Bool {
        switch (content, other.content) {
        case (.head, .head): true
        case (.block(let block, _), .block(let now, _)): block == now
        // 点开的那几步不在这儿，它们变了另外说（Talk.swift）。
        case (.process(let key, let line), .process(let other, let now)): key == other && line.text == now.text
        case (.user(let said, let at), .user(let now, let then)): said == now && (at == nil) == (then == nil)
        default: content == other.content
        }
    }

    /// 照 `ConversationLineView` 的字号、行距和留白估的。
    fileprivate var guess: Double {
        switch content {
        case .head: 42
        case .block(let block, _): block.guess(21) + 14
        case .process(_, let line): max(36, Rough.lines(line.text, 26) * 16) + 8
        case .plan: 30
        case .user(let said, let at): (said.text.isEmpty ? 0 : Rough.lines(said.text, 17) * 25 + 20) + said.attachmentsGuess + 16 + (at == nil ? 0 : 20)
        case .bot(.cut): 45
        case .bot(.errand(let text, _)): Rough.lines(text, 26) * 18 + 20
        case .bot(.wake(let reports, _)): 38 + Double(reports.count) * 76
        case .notes(let notes): min(2, Rough.lines(notes.last?.text ?? "", 28)) * 16 + 18
        }
    }
}

extension UserText {
    /// 照 `MessageAttachments` 排的：图三张一排，别的一份一行。
    fileprivate var attachmentsGuess: Double {
        let paths = Set(attachments), images = paths.count(where: AttachedFile.isPicture)
        let rows = (images + 2) / 3, files = paths.count - images
        return paths.isEmpty ? 0 : Double(rows * 98 + files * 50) - 2
    }
}

extension Markdown.Block {
    /// `room`：一行放得下几个字。
    fileprivate func guess(_ room: Double) -> Double {
        switch self {
        case .heading(let level, let text): Rough.lines(String(text.characters), room) * 23 + (level < 3 ? 6 : 2)
        case .paragraph(let text): Rough.lines(String(text.characters), room) * 26 - 5
        case .code(let text): Double(text.utf8.count { $0 == 10 } + 1) * 19 + 21
        case .list(let items): items.reduce(-9) { $0 + $1.blocks.guess(room - 1.5) + 9 }
        case .quote(let blocks): blocks.guess(room - 1)
        case .table(let head, let rows):
            ([head] + rows).reduce(0) { $0 + ($1.map { Rough.lines(String($0.characters), 15) }.max() ?? 1) * 20 + 16 }
        case .rule: 13
        case .task: 52
        }
    }
}

extension [Markdown.Block] {
    fileprivate func guess(_ room: Double) -> Double { reduce(-14) { $0 + $1.guess(room) + 14 } }
}

private enum Rough {
    /// 汉字占一格，西文占半格。
    static func lines(_ text: String, _ room: Double) -> Double {
        text.split(separator: "\n", omittingEmptySubsequences: false).reduce(0) { sum, line in
            sum + max(1, (line.unicodeScalars.reduce(0) { $0 + ($1.isASCII ? 0.52 : 1) } / room).rounded(.up))
        }
    }
}
