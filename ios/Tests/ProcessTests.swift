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
                case .user(let said, _): .init(said: plain(said.text), lines: [])
                case .notes, .bot: nil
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
    private static func line(_ id: String, _ chars: Int, _ text: String, _ more: String = "") -> String { #"{"id":"\#(id)","chars":\#(chars),"text":"\#(text)","rev":"\#(text)"\#(more)}"# }
    private static func reply(_ cursor: String, keep: Int = 0, lines: Int = 0, waiting: String? = nil, segments: String = "[0]", ended: Bool = false, text: String = "v1", _ rows: String...) -> String {
        let turn = #"{"id":"T","sessionId":"s","segments":\#(segments),"after":null,"at":"2026-12-30T10:00:00.000Z","endedAt":\#(ended ? #""2026-12-30T10:05:00.000Z""# : "null"),"lines":[\#(rows.joined(separator: ","))]}"#
        return #"{"cursor":"\#(cursor)","keep":\#(keep),"lines":\#(lines),"waiting":\#(waiting.map { "\"\($0)\"" } ?? "null"),"texts":\#(ended ? #"{"s":"\#(text)"}"# : "{}"),"turns":[\#(rows.isEmpty ? "" : turn)]}"#
    }
    private static func page(rev: String, _ names: String...) -> String { page(names, rev: rev, from: 0, count: names.count) }
    /// 电脑那样给一页：每一行的号连着它前面的一起算。
    nonisolated private static func page(_ names: [String], rev: String? = nil, from: Int?, count: Int) -> String {
        let from = from ?? max(0, names.count - count)
        let rows = names.indices.dropFirst(from).prefix(count).map { #"{"id":"\#(names[...$0].joined(separator: "/").hashValue)","icon":"run","verb":"跑","object":"\#(names[$0])","mono":true}"# }
        return #"{"total":\#(names.count),"rev":"\#(rev ?? Self.rev(names))","from":\#(from),"rows":[\#(rows.joined(separator: ","))]}"#
    }
    nonisolated private static func rev(_ names: [String]) -> String { names.isEmpty ? "none" : String(names.joined(separator: "/").hashValue) }

    /// 一行过程里的步骤，还会接着变；`hold` 着的时候问了先不答。
    private actor Shelf {
        var names: [String]
        private(set) var asked: [String] = []
        private var held: [CheckedContinuation<Void, Never>] = []
        private var holding = false
        init(_ names: [String]) { self.names = names }
        func put(_ names: [String]) { self.names = names }
        func hold() { holding = true }
        func release() { holding = false; held.forEach { $0.resume() }; held = [] }
        func forget() { asked = [] }
        var waiting: Int { held.count }
        func page(_ from: Int?, _ count: Int) async throws -> ProcessPage {
            asked.append("\(from.map(String.init) ?? "尾")+\(count)")
            // 按问的那一刻答，晚到。
            let body = ProcessTests.page(names, from: from, count: count)
            if holding { await withCheckedContinuation { held.append($0) } }
            return try JSONDecoder().decode(ProcessPage.self, from: Data(body.utf8))
        }
    }
    private func shelf(_ names: [String]) -> (Shelf, ProcessSteps) {
        let shelf = Shelf(names)
        return (shelf, ProcessSteps { try await shelf.page($1, $2) })
    }
    private static func outline(_ line: String, _ names: [String]) throws -> ProcessOutline {
        try #require(ProcessOutline().taking(JSONDecoder().decode(ProcessOutline.Reply.self, from: Data(reply("x", self.line(line, 0, "跑了").replacingOccurrences(of: #""rev":"跑了""#, with: #""rev":"\#(rev(names))""#)).utf8))))
    }
    private func until(_ done: () async -> Bool) async { while !(await done()) { await Task.yield() } }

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
    private func names(_ opened: ProcessSteps.Opened?) -> [String] { opened?.rows.map { if case .step(let step) = $0.content { step.object } else { "话" } } ?? [] }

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
            Self.steps: Self.page(rev: "正在跑 ls", "ls"),
        ])
        let now = ProcessKey(turn: "T", line: "now")
        model.steps.toggle(now, latest: true)
        await until { model.steps.opened[now]?.loaded == true }
        #expect(names(model.steps.opened[now]) == ["ls"])

        // 又做了一步：前一行照旧，只来了后面那一行；点开的跟着长。
        await mac.put("/tasks/t/process", Self.reply("b", lines: 1, Self.line("now", 3, "正在跑 pwd", #","live":true"#)))
        await mac.put(Self.steps, Self.page(rev: "正在跑 pwd", "ls", "pwd"))
        await model.refresh()
        #expect(sketch(model) == ["〔0〕想了一下", "先跑。", "〔now〕正在跑 pwd"])
        #expect(names(model.steps.opened[now]) == ["ls", "pwd"])
        #expect(await mac.seen.last { $0.hasPrefix(Self.steps) } == "\(Self.steps)?count=100&from=0&line=now&turn=T")

        // 收口：几行收成一行，途中的话收进去。
        await mac.put("/tasks/t/sessions", Self.ended)
        await mac.put("/sessions/s/output", Self.said("先跑。\n\n好了。"))
        await mac.put("/tasks/t/process", Self.reply("c", ended: true, Self.line("fold", 3, "跑了 2 条命令", #","folds":true"#)))
        await mac.put(Self.steps, Self.page(rev: "跑了 2 条命令", "话", "ls", "pwd"))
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
        let all = (0..<250).map(String.init)
        let (shelf, steps) = shelf(all)
        let done = ProcessKey(turn: "T", line: "fold"), live = ProcessKey(turn: "T", line: "now")
        steps.toggle(done, latest: false)
        await until { steps.opened[done]?.loaded == true }
        #expect(names(steps.opened[done]).last == "99")
        await steps.more(done)
        await steps.more(done)
        await steps.more(done)
        #expect(names(steps.opened[done]) == all)
        #expect(await shelf.asked == ["0+100", "99+100", "198+100"], "取完了不再问")

        steps.toggle(live, latest: true)
        await until { steps.opened[live]?.loaded == true }
        #expect(names(steps.opened[live]) == Array(all[150...]), "还在跑的先看最近几步")
        await steps.earlier(live)
        await steps.earlier(live)
        #expect(names(steps.opened[live]) == all && steps.opened[live]?.start == 0)
        steps.toggle(live, latest: true)
        #expect(steps.opened[live] == nil)
    }

    @Test func 收起再点开上一次还在路上的那几页不算数() async {
        let all = (0..<250).map(String.init)
        let (shelf, steps) = shelf(all)
        let key = ProcessKey(turn: "T", line: "fold")
        steps.toggle(key, latest: false)
        await until { steps.opened[key]?.loaded == true }
        await shelf.hold()
        async let old: Void = steps.more(key)
        await until { await shelf.waiting == 1 }
        steps.toggle(key, latest: false)
        steps.toggle(key, latest: false)
        await until { await shelf.waiting == 2 }
        #expect(steps.opened[key]?.rows == [], "新的一次自己去问，不等上一次")
        await shelf.release()
        await old
        await until { steps.opened[key]?.loaded == true }
        #expect(names(steps.opened[key]) == Array(all[..<100]) && steps.opened[key]?.start == 0)
        await steps.more(key)
        #expect(names(steps.opened[key]) == Array(all[..<199]))
    }

    @Test func 收着的时候变过再点开是新的() async throws {
        let (shelf, steps) = shelf(["ls"])
        let key = ProcessKey(turn: "T", line: "0")
        steps.toggle(key, latest: false)
        await shelf.hold()
        await until { await shelf.waiting == 1 || steps.opened[key]?.loaded == true }
        steps.toggle(key, latest: false)
        await shelf.put(["ls", "pwd"])
        await shelf.release()
        steps.toggle(key, latest: false)
        await until { steps.opened[key]?.loaded == true }
        #expect(names(steps.opened[key]) == ["ls", "pwd"])
    }

    /// 任务在生成下一步时，刚做完的几步在普通的一行里接着长，名字不变。
    @Test func 哪一行里面变了都跟上没变的不问() async throws {
        let (shelf, steps) = shelf(["ls"])
        let key = ProcessKey(turn: "T", line: "0")
        steps.toggle(key, latest: false)
        await until { steps.opened[key]?.loaded == true }
        await shelf.forget()
        await steps.follow(try Self.outline("0", ["ls"]))
        #expect(await shelf.asked == [])
        for now in [["ls", "pwd"], ["ls", "pwd -P"], ["ls", "pwd -P", "date", "who"], ["cat", "pwd -P", "date", "who"], ["cat", "date"]] {
            await shelf.put(now)
            await steps.follow(try Self.outline("0", now))
            #expect(names(steps.opened[key]) == now && steps.opened[key]?.total == now.count)
        }
        await shelf.forget()
        await steps.follow(try Self.outline("0", ["cat", "date"]))
        #expect(await shelf.asked == [], "跟上了就不再问")
    }

    @Test func 翻到一半的只核对一下位置不动() async throws {
        var all = (0..<250).map(String.init)
        let (shelf, steps) = shelf(all)
        let key = ProcessKey(turn: "T", line: "now")
        steps.toggle(key, latest: false)
        await until { steps.opened[key]?.loaded == true }
        await shelf.forget()
        all.append("250")
        await shelf.put(all)
        await steps.follow(try Self.outline("now", all))
        #expect(await shelf.asked == ["99+1"], "后面多了几步，眼前这一页不用重取")
        #expect(names(steps.opened[key]) == Array(all[..<100]) && steps.opened[key]?.total == 251)

        // 前面的改过：手上那一截照新的重取，还是那几行的位置。
        await steps.more(key)
        all[3] = "改过"
        await shelf.put(all)
        await steps.follow(try Self.outline("now", all))
        #expect(names(steps.opened[key]).prefix(199) == all[..<199] && steps.opened[key]?.start == 0)

        // 往前翻的那一页接上了，后面那些也还得跟上。
        let tail = ProcessKey(turn: "T", line: "tail")
        steps.toggle(tail, latest: true)
        await until { steps.opened[tail]?.loaded == true }
        all[160] = "又改过"
        await shelf.put(all)
        await steps.earlier(tail)
        #expect(steps.opened[tail]?.start == 52)
        await steps.follow(try Self.outline("tail", all))
        #expect(steps.opened[tail]?.start == 52)
        #expect(names(steps.opened[tail]) == Array(all[steps.opened[tail]!.start...].prefix(steps.opened[tail]!.rows.count)))
    }

    @Test func 正在问的时候又变了问完接着补上() async throws {
        let (shelf, steps) = shelf(["ls"])
        let key = ProcessKey(turn: "T", line: "0")
        await shelf.hold()
        steps.toggle(key, latest: false)
        await until { await shelf.waiting == 1 }
        await shelf.put(["ls", "pwd"])
        await steps.follow(try Self.outline("0", ["ls", "pwd"]))
        await shelf.release()
        await until { steps.opened[key]?.total == 2 }
        #expect(names(steps.opened[key]) == ["ls", "pwd"])
    }

    /// 跟上一版的那一问还在路上，会话又往前走了：回来以后接着跟，不等下一次轮询。
    @Test func 跟着的时候又变了跟到最后一版() async throws {
        let (shelf, steps) = shelf(["a"])
        let key = ProcessKey(turn: "T", line: "0")
        steps.toggle(key, latest: false)
        await until { steps.opened[key]?.loaded == true }
        await shelf.put(["a", "b"])
        await shelf.hold()
        let outline = try Self.outline("0", ["a", "b"])
        let first = Task { await steps.follow(outline) }
        await until { await shelf.waiting == 1 }
        await shelf.put(["a", "b", "c"])
        await steps.follow(try Self.outline("0", ["a", "b", "c"]))
        await shelf.release()
        await first.value
        #expect(names(steps.opened[key]) == ["a", "b", "c"])
        await shelf.forget()
        await steps.follow(try Self.outline("0", ["a", "b", "c"]))
        #expect(await shelf.asked == [], "跟上了就不再问")
    }

    @Test func 正在问的时候翻页问完接着翻() async throws {
        var all = (0..<250).map(String.init)
        let (shelf, steps) = shelf(all)
        let key = ProcessKey(turn: "T", line: "0")
        steps.toggle(key, latest: false)
        await until { steps.opened[key]?.loaded == true }
        all.append("250")
        await shelf.put(all)
        await shelf.hold()
        let outline = try Self.outline("0", all)
        let first = Task { await steps.follow(outline) }
        await until { await shelf.waiting == 1 }
        // 滑到底那一下来问的一方随即没了（那一行滑出了屏幕）。
        let row = Task { await steps.more(key) }
        row.cancel()
        await Task.yield()
        await shelf.release()
        await first.value
        await until { names(steps.opened[key]) == Array(all[..<199]) }
        #expect(steps.opened[key]?.problem == nil)
    }

    /// 离开页面会取消那一轮轮询，办到一半的照样办完。
    @Test func 来问的那一方取消了照样问完() async throws {
        let (shelf, steps) = shelf(["a"])
        let key = ProcessKey(turn: "T", line: "0")
        steps.toggle(key, latest: false)
        await until { steps.opened[key]?.loaded == true }
        await shelf.put(["a", "b"])
        await shelf.hold()
        let outline = try Self.outline("0", ["a", "b"])
        let poll = Task { await steps.follow(outline) }
        await until { await shelf.waiting == 1 }
        poll.cancel()
        await shelf.release()
        await until { names(steps.opened[key]) == ["a", "b"] }
        #expect(steps.opened[key]?.problem == nil)
    }

    @Test func 里面的都没了和又有了都跟上() async throws {
        let (shelf, steps) = shelf(["a"])
        let key = ProcessKey(turn: "T", line: "0")
        steps.toggle(key, latest: false)
        await until { steps.opened[key]?.loaded == true }
        for now in [[], ["b"], ["b", "c"], []] {
            await shelf.put(now)
            await steps.follow(try Self.outline("0", now))
            #expect(names(steps.opened[key]) == now && steps.opened[key]?.total == now.count)
        }
        await shelf.forget()
        await steps.follow(try Self.outline("0", []))
        #expect(await shelf.asked == [], "空着也有版本，没变就不问")
    }

    @Test func 收了尾的会话被改过正文跟着过程一起换() async {
        let (mac, model) = await open([
            "/tasks/t/sessions": Self.ended, "/sessions/s/output": Self.said("先看看。\n\n好了。"),
            "/tasks/t/process": Self.reply("a", ended: true, Self.line("fold", 4, "跑了 2 条命令", #","folds":true"#)),
        ])
        #expect(sketch(model) == ["〔fold〕跑了 2 条命令", "好了。"])
        await mac.put("/sessions/s/output", Self.said("看。\n\n好了。"))
        await mac.put("/tasks/t/process", Self.reply("b", ended: true, text: "v2", Self.line("fold", 2, "跑了 2 条命令", #","folds":true"#)))
        await model.pull(all: false)
        #expect(sketch(model) == ["〔fold〕跑了 2 条命令", "好了。"], "位置是新的，正文也得是新的")
        // 只改了结论：过程一个字没变，那一行摆在哪儿也没变。
        await mac.put("/sessions/s/output", Self.said("看。\n\n改好了。"))
        await mac.put("/tasks/t/process", Self.reply("b", ended: true, text: "v3", Self.line("fold", 2, "跑了 2 条命令", #","folds":true"#)))
        await model.pull(all: false)
        #expect(sketch(model) == ["〔fold〕跑了 2 条命令", "改好了。"])
        await mac.forget()
        await model.pull(all: false)
        #expect(await mac.seen.contains { $0.hasPrefix("/sessions/s/output") } == false, "没变的不重读")
    }

    @Test func 步骤没取到能再来() async {
        let (mac, model) = await open(["/sessions/s/output": Self.said("好。"), "/tasks/t/process": Self.reply("a", ended: true, Self.line("0", 0, "跑了 ls")), Self.steps: Self.page(rev: "跑了 ls", "ls")])
        await mac.fail(Self.steps, 500)
        let key = ProcessKey(turn: "T", line: "0")
        model.steps.toggle(key, latest: false)
        await until { model.steps.opened[key]?.problem != nil }
        await mac.fail(Self.steps, nil)
        await model.steps.retry(key)
        #expect(names(model.steps.opened[key]) == ["ls"] && model.steps.opened[key]?.problem == nil)
    }
}
