import Foundation
import Testing
@testable import NaviCore

struct StretchTests {
    private func lines(_ source: String) -> [ConversationLine] {
        ConversationLine.lines([ConversationRow(id: "a", content: .agent(source: source, parts: [.prose(Markdown.parse(source))], speaker: "x", start: nil, end: nil))])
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

    @Test func 过程那一行说法没换就不用重量() throws {
        func stretch(_ line: String, _ text: String, rev: String) throws -> Stretch {
            let line = try JSONDecoder().decode(ProcessOutline.Line.self, from: Data(#"{"id":"\#(line)","chars":0,"text":"\#(text)","rev":"\#(rev)"}"#.utf8))
            return Stretch(lines: [ConversationLine(id: "p", content: .process(ProcessKey(turn: "T", line: line.id), line))], guess: 0)
        }
        let one = try stretch("0", "跑了 2 条命令", rev: "a")
        #expect(one.stands(as: try stretch("0", "跑了 2 条命令", rev: "b")))
        #expect(!one.stands(as: try stretch("0", "跑了 3 条命令", rev: "b")))
        #expect(!one.stands(as: try stretch("fold", "跑了 2 条命令", rev: "a")), "换成了别的一行，点没点开不一样")
    }
}
