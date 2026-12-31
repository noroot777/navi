import Foundation
import Testing
@testable import NaviCore

struct BotSamples: Decodable {
    struct Avatar: Decodable { var seed: String; var svg: String }
    struct Rail: Decodable { var bots: [Bot]; var tasks: [TaskItem]; var reads: ReadBook; var busy: [String]; var unread: [String] }
    struct Report: Decodable, Equatable { var kind: String; var taskId: String }
    struct Wake: Decodable { var text: String; var reports: [Report]? }
    struct Cut: Decodable { var notice: Transcript.Cut; var label: String }
    struct Day: Decodable { var text: String; var value: String }
    struct Refs: Decodable { var text: String; var ids: [String] }
    var avatars: [Avatar]
    var rail: Rail
    var wakes: [Wake]
    var cuts: [Cut]
    var days: [Day]
    var now: String
    var refs: [Refs]
    var label: String
    var wakeOrigin: String
    var wakeText: String
    var talk: String

    static func load() throws -> BotSamples {
        struct File: Decodable { var bots: BotSamples }
        let path = try #require(ProcessInfo.processInfo.environment["NAVI_SAMPLES"], "从 node ios/scripts/test-core.mjs 跑")
        return try JSONDecoder().decode(File.self, from: Data(contentsOf: URL(filePath: path))).bots
    }
}

struct BotRules {
    let samples: BotSamples
    init() throws { samples = try BotSamples.load() }

    @Test func 同一个种子是同一张脸() {
        #expect(samples.avatars.count > 12 && Set(samples.avatars.map(\.svg)).count > 10)
        for sample in samples.avatars { #expect(BotFaces.svg(seed: sample.seed) == sample.svg, "\(sample.seed)") }
    }

    @Test func 系统送来的几样怎么说() throws {
        for wake in samples.wakes { #expect(BotInput.reports(wake.text)?.map { .init(kind: $0.kind, taskId: $0.task) } == wake.reports) }
        #expect(samples.wakes[0].reports?.count == 5)
        for cut in samples.cuts { #expect(cut.notice.label == cut.label) }
        let now = try #require(Instant.parse(samples.now))
        for day in samples.days {
            let made = try JSONDecoder().decode(BotDay.self, from: Data(#"{"day":"\#(day.text)","tasks":[]}"#.utf8))
            var calendar = Calendar(identifier: .gregorian)
            calendar.timeZone = .current
            #expect(made.label(now: now, calendar: calendar) == day.value)
        }
        #expect(BotInput.errand("现在是早上\n\(samples.label)甲\n\(samples.label) 汇总 ") == "汇总" && BotInput.errand("没有标签") == "没有标签")
    }

    @Test func 话里提到的任务() {
        for sample in samples.refs { #expect(TaskRef.ids(sample.text) == sample.ids, "\(sample.text)") }
        #expect(TaskRef.spoken("看 [[task:x]] 和 [[task:y]]") { $0 == "x" ? "修登录" : nil } == "看 「修登录」 和 「任务」")
        #expect(TaskRef.id(TaskRef.link("a_b-c")) == "a_b-c" && TaskRef.id(URL(string: "https://a.b")) == nil)
        func parsed(_ text: String) -> [Markdown.Block] { Markdown.parse(text, tasks: true) }
        #expect(parsed("[[task:a]]\n [[task:b]] ") == [.task("a"), .task("b")], "单独成行的是一张张卡")
        #expect(parsed("- [[task:a]]") == [.list([.init(marker: "•", blocks: [.task("a")])])])
        guard case .paragraph(let line) = parsed("**[[task:a_b_c]]** 好了，`[[task:x]]`").first else { Issue.record("不是一段"); return }
        #expect(line.runs.map { TaskRef.id($0.link) } == ["a_b_c", nil, nil])
        #expect(String(line.characters).hasSuffix("好了，[[task:x]]"), "代码里的不认")
        #expect(Markdown.parse("[[task:a]]") == [.paragraph(AttributedString("[[task:a]]"))], "别的任务里照原样写")
    }

    @Test(arguments: [
        ("@codex 修一下", "codex", "修一下"), ("修一下 @Codex", "codex", "修一下"), ("让@codex 修", nil, "让@codex 修"), ("@codex帮我修", "codex", "帮我修"), ("@codex，帮我修", "codex", "帮我修"),
        ("先 @claude 再\n@codex 修", "codex", "先 再\n修"), ("看 @codex/a.ts 和 @claude.md", nil, "看 @codex/a.ts 和 @claude.md"), ("@gemini 修", nil, "@gemini 修"), ("a@codex.com", nil, "a@codex.com"),
        ("@code 修", nil, "@code 修"), ("交给 @codex.", "codex", "交给 ."), ("@codex", "codex", ""), ("没点名  ", nil, "没点名  "),
    ] as [(String, String?, String)])
    func 点名交给谁(_ text: String, _ agent: String?, _ rest: String) {
        let found = BotMention(text, types: ["claude", "codex"])
        #expect(found.agent == agent && found.text == rest)
        if agent != nil { #expect(BotMention.suspects(text)) }
    }

    @Test func 会话里Bot特有的几行() throws {
        let session = try JSONDecoder().decode(Session.self, from: Data(#"{"id":"s","agentType":"claude","turnEnds":{"a":"2026-12-30T10:02:00.000Z","b":null,"c":"2026-12-30T09:02:00.000Z"}}"#.utf8))
        #expect(session.lastTurnEnd == "2026-12-30T10:02:00.000Z")
        func rows(_ bot: Bool) -> [ConversationRow] { Conversation.rows([.init(session: session, output: samples.talk, notices: [])], taskEndedAt: nil, bot: bot) }
        let inputs = rows(true).compactMap { if case .bot(let input) = $0.content { input } else { nil } }
        #expect(inputs.count == 4)
        #expect(inputs.first == .errand("汇总", at: Instant.parse("2026-12-30T10:01:00.000Z")))
        #expect(inputs.contains(.cut("较早的对话已压缩 · 接口")) && inputs.contains(.cut("上下文已清空")))
        guard case .wake(let reports, let at) = inputs.last else { Issue.record("没认出回报"); return }
        #expect(reports.count == 5 && at != nil)
        #expect(rows(true).contains { if case .agent(_, let parts, _, _, _) = $0.content { parts.contains(.prose([.paragraph(AttributedString("派出去了：")), .task("x1")])) } else { false } })
        #expect(!rows(false).contains { if case .bot = $0.content { true } else { false } }, "别的任务照旧")
    }
}
