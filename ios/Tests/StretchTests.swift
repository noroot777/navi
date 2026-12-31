import Foundation
import Testing
@testable import NaviCore

struct StretchTests {
    private func lines(_ source: String) -> [ConversationLine] {
        ConversationLine.lines([ConversationRow(id: "a", content: .agent(source: source, blocks: Markdown.parse(source), speaker: "x", start: nil, end: nil))])
    }
    private func talk(_ count: Int) -> String { (0..<count).map { "第\($0)段" + String(repeating: "说的话。", count: $0 % 30) }.joined(separator: "\n\n") }

    @Test func 一行不丢也不乱() {
        let all = lines(talk(400))
        #expect(Stretch.cut(all).flatMap(\.lines) == all)
        #expect(Stretch.cut([]).isEmpty)
    }

    @Test func 后面再添前面的段不变() {
        let before = Stretch.cut(lines(talk(300))), after = Stretch.cut(lines(talk(420)))
        #expect(after.count > before.count)
        for (old, new) in zip(before.dropLast(), after) {
            #expect(old.id == new.id && old.guess == new.guess)
            // 原文长了，写完的那几段不用重量。
            #expect(old != new && old.stands(as: new))
        }
    }

    @Test func 一段只装得下大约半屏() {
        for stretch in Stretch.cut(lines(talk(400))).dropLast() {
            #expect(stretch.guess >= 360)
            #expect(Stretch.cut(Array(stretch.lines.dropLast())).count <= 1)
        }
    }

    @Test func 字变了要重量() {
        let one = Stretch.cut(lines("一\n\n二")), two = Stretch.cut(lines("一\n\n三"))
        #expect(!one[0].stands(as: two[0]))
        let short = Stretch(lines: [ConversationLine(id: "n", content: .notes([.init(text: "甲", at: nil)]))], guess: 0)
        let long = Stretch(lines: [ConversationLine(id: "n", content: .notes([.init(text: "甲", at: nil), .init(text: "乙", at: nil)]))], guess: 0)
        #expect(!short.stands(as: long) && short.stands(as: short))
    }
}
