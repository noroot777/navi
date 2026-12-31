import Foundation
import Testing
@testable import NaviCore

/// 执行过程：摆在会话的哪儿、只接新来的那一截、开着的一直开着，没有这个接口的电脑照旧。
@MainActor @Suite(.timeLimit(.minutes(1)))
struct ProcessTests {
    struct Sample: Decodable, Sendable {
        struct Shown: Decodable, Equatable, Sendable { var said: String; var lines: [String] }
        var session: Session
        var output: String
        var reply: ProcessOutline.Reply
        var shown: [Shown]
    }

    private func plain(_ text: String) -> String { String(String.UnicodeScalarView(text.unicodeScalars.filter { !" \t\n\r".unicodeScalars.contains($0) })) }

    @Test func 会话排得跟电脑上一样() throws {
        let samples = try SharedRules.load().process
        #expect(samples.count == 400)
        for (index, sample) in samples.enumerated() {
            let outline = try #require(ProcessOutline().taking(sample.reply))
            let rows = Conversation.rows([.init(session: sample.session, output: sample.output, notices: [])], process: outline, taskEndedAt: nil)
            let shown = rows.compactMap { row -> Sample.Shown? in
                switch row.content {
                case .agent(let source, let parts, _, _, _):
                    .init(said: plain(source), lines: parts.compactMap {
                        switch $0 {
                        case .prose: nil
                        case .process(_, let line): line.text
                        case .plan(_, _, let text): text
                        }
                    })
                case .user(let text, _): .init(said: plain(text), lines: [])
                case .notes: nil
                }
            }
            #expect(shown == sample.shown, "第 \(index) 份")
            let ids = ConversationLine.lines(rows).map(\.id)
            #expect(Set(ids).count == ids.count, "第 \(index) 份")
        }
    }

    // MARK: 一条任务页

    private static let ended = #"[{"id":"s","role":"single","agentType":"claude","startedAt":"2026-12-30T10:00:00.000Z","endedAt":"2026-12-30T10:05:00.000Z"}]"#
    private static let running = #"[{"id":"s","role":"single","agentType":"claude","startedAt":"2026-12-30T10:00:00.000Z"}]"#
    private static let steps = "/tasks/t/process/steps"
    private static func said(_ text: String...) -> String { text.enumerated().map { "\u{1e}{\"t\":\"agent\",\"seq\":\($0.offset),\"turnStartedAt\":\"2026-12-30T10:00:00.000Z\"}\n\($0.element)" }.joined(separator: "\n") }
    private static func line(_ id: String, _ chars: Int, _ text: String, _ more: String = "") -> String { #"{"id":"\#(id)","chars":\#(chars),"text":"\#(text)","count":1\#(more)}"# }
    private static func reply(_ cursor: String, keep: Int = 0, lines: Int = 0, waiting: String? = nil, segments: String = "[0]", ended: Bool = false, _ rows: String...) -> String {
        let turn = #"{"id":"T","sessionId":"s","segments":\#(segments),"after":null,"at":"2026-12-30T10:00:00.000Z","endedAt":\#(ended ? #""2026-12-30T10:05:00.000Z""# : "null"),"lines":[\#(rows.joined(separator: ","))]}"#
        return #"{"cursor":"\#(cursor)","keep":\#(keep),"lines":\#(lines),"waiting":\#(waiting.map { "\"\($0)\"" } ?? "null"),"turns":[\#(rows.isEmpty ? "" : turn)]}"#
    }
    private static func page(_ total: Int, _ names: String...) -> String { #"{"total":\#(total),"rows":[\#(names.map { #"{"icon":"run","verb":"跑","object":"\#($0)","mono":true}"# }.joined(separator: ","))]}"# }

    private func open(_ bodies: [String: String], refusing: Int? = nil) async -> (mac: FakeMac, model: TaskModel) {
        let task = #"{"id":"t","projectId":"p","title":"x","status":"running"}"#
        let mac = FakeMac(["/tasks": "[\(task)]", "/tasks/t": task, "/tasks/t/sessions": Self.running].merging(bodies) { $1 })
        if let refusing { await mac.fail("/tasks/t/process", refusing) }
        let model = TaskModel(id: "t", desk: Desk(api: API(client: Client(base: "http://mac", transport: { try await mac.answer($0) }))))
        await model.refresh()
        return (mac, model)
    }

    /// 屏上从上到下：正文写原文，过程写「〔名字〕那句话」。
    private func sketch(_ model: TaskModel) -> [String] {
        model.lines.compactMap {
            switch $0.content {
            case .block(.paragraph(let text), _): String(text.characters)
            case .process(let key, let line): "〔\(key.line)〕\(line.text)"
            case .plan: "计划"
            default: nil
            }
        }
    }
    private func names(_ opened: ProcessSteps.Opened?) -> [String] { opened?.rows.map { if case .step(let step) = $0 { step.object } else { "话" } } ?? [] }
    private func until(_ done: () -> Bool) async { while !done() { await Task.yield() } }

    @Test(arguments: [404, 403]) func 老电脑没有这个接口会话照常(_ status: Int) async {
        let (mac, model) = await open(["/sessions/s/output": Self.said("先看看。"), "/sessions/s/notices": #"[{"at":"2026-12-30T10:01:00.000Z","text":"上游在重试"}]"#], refusing: status)
        await model.refresh()
        #expect(sketch(model) == ["先看看。"] && model.problem == nil && model.thinking == nil)
        #expect(await mac.seen.filter { $0.hasPrefix("/tasks/t/process") }.count == 1, "问过一次就不再问")
        #expect(model.lines.contains { if case .notes = $0.content { true } else { false } }, "上游的提示照旧单独说")
    }

    @Test func 读岔了一次不影响会话下次接着要() async {
        let (mac, model) = await open(["/sessions/s/output": Self.said("先看看。"), "/tasks/t/process": Self.reply("a", Self.line("now", 4, "正在跑 ls", #","live":true"#))])
        #expect(sketch(model) == ["先看看。", "〔now〕正在跑 ls"])
        await mac.fail("/tasks/t/process", 500)
        await mac.put("/sessions/s/output", Self.said("先看看。\n\n再说。"))
        await model.refresh()
        #expect(sketch(model) == ["先看看。", "〔now〕正在跑 ls", "再说。"] && model.problem == nil)
        await mac.fail("/tasks/t/process", nil)
        await mac.put("/tasks/t/process", Self.reply("b", lines: 0, Self.line("now", 4, "跑了 ls")))
        await model.refresh()
        #expect(sketch(model) == ["先看看。", "〔now〕跑了 ls", "再说。"])
        #expect(await mac.seen.last { $0.hasPrefix("/tasks/t/process") } == "/tasks/t/process?have=a")
    }

    @Test func 跑着的时候只接新的收口时开着的还开着() async throws {
        let (mac, model) = await open([
            "/sessions/s/output": Self.said("先跑。\n\n"),
            "/tasks/t/process": Self.reply("a", Self.line("0", 0, "想了一下"), Self.line("now", 3, "正在跑 ls", #","live":true"#)),
            Self.steps: Self.page(1, "ls"),
        ])
        let now = ProcessKey(turn: "T", line: "now")
        model.steps.toggle(now, latest: true)
        await until { model.steps.opened[now]?.loaded == true }
        #expect(names(model.steps.opened[now]) == ["ls"])

        // 又做了一步：前一行照旧，只来了后面那一行；点开的跟着长。
        await mac.put("/tasks/t/process", Self.reply("b", lines: 1, Self.line("now", 3, "正在跑 pwd", #","live":true"#)))
        await mac.put(Self.steps, Self.page(2, "ls", "pwd"))
        await model.refresh()
        #expect(sketch(model) == ["〔0〕想了一下", "先跑。", "〔now〕正在跑 pwd"])
        #expect(names(model.steps.opened[now]) == ["ls", "pwd"])
        #expect(await mac.seen.last { $0.hasPrefix(Self.steps) } == "\(Self.steps)?from=0&line=now&turn=T", "从手上最后一步起要：它自己也会变")

        // 收口：几行收成一行，途中的话收进去。
        await mac.put("/tasks/t/sessions", Self.ended)
        await mac.put("/sessions/s/output", Self.said("先跑。\n\n好了。"))
        await mac.put("/tasks/t/process", Self.reply("c", ended: true, Self.line("fold", 3, "跑了 2 条命令", #","folds":true"#)))
        await mac.put(Self.steps, Self.page(3, "话", "ls", "pwd"))
        await model.refresh()
        #expect(sketch(model) == ["〔fold〕跑了 2 条命令", "好了。"])
        #expect(Array(model.steps.opened.keys) == [ProcessKey(turn: "T", line: "fold")])
        #expect(names(model.steps.opened[ProcessKey(turn: "T", line: "fold")]) == ["话", "ls", "pwd"])
        guard case .block(_, let source) = try #require(model.lines.last).content else { Issue.record("最后一行该是正文"); return }
        #expect(source == "好了。", "长按选字的那份不带收进去的话")
    }

    @Test func 接不上手上那份就整份重要() async {
        let (mac, model) = await open(["/sessions/s/output": Self.said("好。"), "/tasks/t/process": Self.reply("a", Self.line("0", 0, "跑了 ls"))])
        await mac.put("/tasks/t/process", Self.reply("b", keep: 5, Self.line("0", 0, "跑了 pwd")))
        await mac.forget()
        await model.refresh()
        #expect(await mac.seen.filter { $0.hasPrefix("/tasks/t/process") } == ["/tasks/t/process?have=a", "/tasks/t/process"])
        #expect(sketch(model).last == "好。", "还是接不上：只是没有这一行")
        await mac.put("/tasks/t/process", Self.reply("c", Self.line("0", 0, "跑了 pwd")))
        await model.refresh()
        #expect(sketch(model) == ["〔0〕跑了 pwd", "好。"])
    }

    @Test func 只有过程的回合和还没开口都看得见() async {
        let (mac, model) = await open(["/sessions/s/output": "", "/tasks/t/process": Self.reply("a", waiting: "在想")])
        #expect(sketch(model) == [] && model.thinking == "在想")
        await mac.put("/tasks/t/process", Self.reply("b", segments: "[]", Self.line("now", 0, "正在读 a.ts", #","live":true"#)))
        await model.refresh()
        #expect(sketch(model) == ["〔now〕正在读 a.ts"] && model.thinking == nil)
        #expect(model.lines.first.map { if case .head(let speaker, _, _) = $0.content { speaker } else { "" } } == "claude")
    }

    @Test func 几百步的一次取一页() async {
        actor Asked { var from: [Int] = []; func add(_ at: Int) { from.append(at) } }
        let asked = Asked()
        let steps = ProcessSteps { _, from in
            await asked.add(from)
            let rows = (from..<min(250, from + 100)).map { #"{"icon":"run","verb":"跑","object":"\#($0)"}"# }
            return try JSONDecoder().decode(ProcessPage.self, from: Data(#"{"total":250,"rows":[\#(rows.joined(separator: ","))]}"#.utf8))
        }
        let done = ProcessKey(turn: "T", line: "fold"), live = ProcessKey(turn: "T", line: "now")
        steps.toggle(done, latest: false)
        await until { steps.opened[done]?.loaded == true }
        #expect(names(steps.opened[done]).last == "99")
        await steps.more(done)
        await steps.more(done)
        await steps.more(done)
        #expect(names(steps.opened[done]) == (0..<250).map(String.init))
        #expect(await asked.from == [0, 100, 200], "取完了不再问")

        steps.toggle(live, latest: true)
        await until { steps.opened[live]?.start == 150 }
        #expect(names(steps.opened[live]) == (150..<250).map(String.init), "还在跑的先看最近几步")
        await steps.earlier(live)
        await steps.earlier(live)
        #expect(names(steps.opened[live]) == (0..<250).map(String.init))
        steps.toggle(live, latest: true)
        #expect(steps.opened[live] == nil)
    }

    @Test func 步骤没取到能再来() async {
        let (mac, model) = await open(["/sessions/s/output": Self.said("好。"), "/tasks/t/process": Self.reply("a", ended: true, Self.line("0", 0, "跑了 ls")), Self.steps: Self.page(1, "ls")])
        await mac.fail(Self.steps, 500)
        let key = ProcessKey(turn: "T", line: "0")
        model.steps.toggle(key, latest: false)
        await until { model.steps.opened[key]?.problem != nil }
        await mac.fail(Self.steps, nil)
        await model.steps.retry(key)
        #expect(names(model.steps.opened[key]) == ["ls"] && model.steps.opened[key]?.problem == nil)
    }
}
