import Foundation
import Testing
@testable import NaviCore

@MainActor @Suite(.timeLimit(.minutes(1)))
struct BotStoreTests {
    private static let bots = #"[{"id":"b","name":"小助手","avatar":{"kind":"seed","seed":"xia"},"taskId":"c","conversationStatus":"done","lastReplyAt":"2026-12-30T10:05:00.000Z","persona":"","paused":true},{"id":"n","name":"新来的","avatar":{"kind":"hologram"},"taskId":"d","conversationStatus":"idle","lastReplyAt":null},{"没有编号":1}]"#
    private static let done = #"{"id":"c","projectId":"hidden","title":"","status":"done","botId":"b"}"#
    private static let running = #"{"id":"c","projectId":"hidden","title":"","status":"running","botId":"b"}"#
    private static func book(_ rev: Int, _ round: String? = nil, owner: String = "我") -> String {
        #"{"owner":"\#(owner)","rev":\#(rev),"reads":{\#(round.map { #""c":{"event":"e","round":\#(Int64(Instant.parse($0)!.timeIntervalSince1970 * 1000))}"# } ?? "")}}"#
    }

    private func open(_ bodies: [String: String] = [:]) async -> (mac: FakeMac, desk: Desk) {
        let mac = FakeMac(["/bots": Self.bots, "/task-reads": Self.book(1), "PUT /task-reads": Self.book(2, "2026-12-30T10:05:00.000Z")].merging(bodies) { $1 })
        let desk = Desk(api: API(client: Client(base: "http://mac", transport: { try await mac.answer($0) })))
        await desk.refresh()
        await desk.bots.refresh()
        return (mac, desk)
    }
    /// 等到它自己跑完的那一步。到了时限就算没等到。
    private func settle(_ done: () async -> Bool) async { while !Task.isCancelled, !(await done()) { await Task.yield() } }

    @Test func 两颗点跟电脑上判得一样() async throws {
        let path = try #require(ProcessInfo.processInfo.environment["NAVI_SAMPLES"])
        let raw = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: URL(filePath: path))) as? [String: Any])
        let rail = try #require((raw["bots"] as? [String: Any])?["rail"] as? [String: Any]), samples = try BotSamples.load().rail
        func text(_ key: String) throws -> String { String(decoding: try JSONSerialization.data(withJSONObject: try #require(rail[key])), as: UTF8.self) }
        let (_, desk) = await open(["/bots": try text("bots"), "/tasks": try text("tasks"), "/task-reads": try text("reads")])
        #expect(desk.bots.list.count == samples.bots.count && !samples.busy.isEmpty && !samples.unread.isEmpty)
        #expect(desk.bots.busy(among: desk.tasks) == Set(samples.busy))
        #expect(Set(desk.bots.list.filter(desk.bots.isUnread).map(\.id)) == Set(samples.unread))
    }

    @Test(arguments: [403, 404]) func 老电脑没有Bot就什么都不出现(_ status: Int) async {
        let mac = FakeMac([:])
        await mac.fail("/bots", status)
        let desk = Desk(api: API(client: Client(base: "http://mac", transport: { try await mac.answer($0) })))
        await desk.refresh()
        await desk.bots.refresh()
        #expect(desk.bots.list.isEmpty && desk.loaded && desk.trouble == nil)
        #expect(await mac.seen.contains("/task-reads") == false, "没有 Bot 就不去问看过没有")
    }

    @Test func 一时没拉到的留着手上的() async {
        let (mac, desk) = await open()
        #expect(desk.bots.list.map(\.id) == ["b", "n"] && desk.bots.bot("n")?.avatar == nil, "认不出的头像不连累这一个")
        await mac.fail("/bots", 500)
        await desk.bots.refresh()
        #expect(desk.bots.list.count == 2)
    }

    @Test func 看过就记到电脑上() async throws {
        let (mac, desk) = await open()
        let bot = try #require(desk.bots.bot("b"))
        let quiet = try #require(desk.bots.bot("n"))
        #expect(desk.bots.isUnread(bot) && !desk.bots.isUnread(quiet))
        desk.bots.saw("c", through: "2026-12-30T10:04:00.000Z")
        #expect(desk.bots.isUnread(bot), "看到的是更早那一轮")
        desk.bots.saw("c", through: "2026-12-30T10:05:00.000Z")
        #expect(!desk.bots.isUnread(bot), "当场就灭，不等电脑回音")
        await settle { await mac.sent["PUT /task-reads"]?.contains("10:05") == true }
        let sent = try #require(await mac.sent["PUT /task-reads"])
        #expect(sent.contains(#""owner":"我""#) && sent.contains(#""round":1798625100000"#) && sent.contains(#""event":"bot-seen:2026-12-30T10:05:00.000Z""#), "\(sent)")
    }

    @Test func 在电脑上看过这边也灭() async throws {
        let (mac, desk) = await open()
        let bot = try #require(desk.bots.bot("b"))
        #expect(desk.bots.isUnread(bot))
        await mac.put("/task-reads", Self.book(5, "2026-12-30T10:05:00.000Z"))
        for _ in 0..<3 { await desk.bots.refresh() }
        #expect(!desk.bots.isUnread(bot))
        // 没有亮着的就不再问。
        await mac.forget()
        for _ in 0..<5 { await desk.bots.refresh() }
        #expect(await mac.seen.contains("/task-reads") == false)
    }

    /// 看过了，可是没送到。
    private func unsent() async -> (mac: FakeMac, desk: Desk) {
        let (mac, desk) = await open()
        await mac.fail("PUT /task-reads", 500)
        desk.bots.saw("c", through: "2026-12-30T10:05:00.000Z")
        // 它自己那一趟收了尾，才轮得到刷新来发。
        await settle {
            await desk.bots.refresh()
            return await mac.seen.filter { $0 == "PUT /task-reads" }.count > 1
        }
        await mac.forget()
        return (mac, desk)
    }

    @Test func 没送到的下一轮接着送() async {
        let (mac, desk) = await unsent()
        await mac.fail("PUT /task-reads", nil)
        await desk.bots.refresh()
        #expect(await mac.seen.contains("PUT /task-reads"))
        await mac.forget()
        await desk.bots.refresh()
        #expect(await mac.seen.contains("PUT /task-reads") == false, "送到了就不再送")
    }

    /// 电脑可能在收的时候说不是他的，也可能先读到了别人的那份。
    @Test(arguments: [true, false]) func 换了人之前看过的不算到新来的头上(_ refused: Bool) async throws {
        let (mac, desk) = await unsent()
        let bot = try #require(desk.bots.bot("b"))
        #expect(!desk.bots.isUnread(bot))
        await mac.put("/task-reads", Self.book(1, owner: "你"))
        if refused {
            await mac.fail("PUT /task-reads", 409)
            await desk.bots.refresh()
            await mac.fail("PUT /task-reads", nil)
        } else {
            await mac.put("PUT /task-reads", Self.book(1, owner: "你"))
            await mac.fail("PUT /task-reads", nil)
            await desk.bots.refresh()
        }
        await mac.forget()
        for _ in 0..<3 { await desk.bots.refresh() }
        #expect(await mac.seen.contains("PUT /task-reads") == false, "原先那位的一条都不重送")
        #expect(desk.bots.isUnread(bot), "新来的这位还没看过")
        await mac.put("PUT /task-reads", Self.book(2, "2026-12-30T10:05:00.000Z", owner: "你"))
        desk.bots.saw("c", through: "2026-12-30T10:05:00.000Z")
        await settle { await mac.seen.contains("PUT /task-reads") }
        #expect(await mac.sent["PUT /task-reads"]?.contains(#""owner":"你""#) == true && !desk.bots.isUnread(bot))
    }

    // MARK: 对话

    private static let sessions = #"[{"id":"s","role":"single","agentType":"claude","startedAt":"2026-12-30T10:00:00.000Z","endedAt":"2026-12-30T10:05:00.000Z","turnEnds":{"2026-12-30T10:00:00.000Z":"2026-12-30T10:05:00.000Z"}}]"#
    private static func text(_ text: String, keep: Int = 0, cursor: String = "1.a") -> String {
        String(decoding: try! JSONSerialization.data(withJSONObject: ["cursor": cursor, "keep": keep, "text": text]), as: UTF8.self)
    }
    private static let cut = "\u{1e}{\"t\":\"system\",\"text\":\"x\",\"notice\":{\"kind\":\"context.cut\",\"cut\":\"compact\",\"trigger\":\"manual\"}}\n"

    private func talk(_ bodies: [String: String] = [:]) async -> (mac: FakeMac, desk: Desk, model: TaskModel) {
        let (mac, desk) = await open(["/tasks/c": Self.done, "/tasks/c/sessions": Self.sessions, "/sessions/s/output": Self.text("你好。\n")].merging(bodies) { $1 })
        let model = TaskModel(id: "c", desk: desk, bot: true)
        await model.refresh()
        return (mac, desk, model)
    }

    @Test func 对话那条任务不进列表也不问审查() async throws {
        let (mac, desk, model) = await talk()
        #expect(desk.tasks.isEmpty && desk.task("c")?.botId == "b")
        #expect(model.lines.count == 2 && model.shownThrough == "2026-12-30T10:05:00.000Z")
        #expect(await !mac.seen.contains { $0.contains("review") || $0.contains("free-workflow") })
        // 单取的那份更新得勤，两颗点跟着它走；后来的名单又盖过它。
        await desk.bots.refresh()
        desk.put(try JSONDecoder().decode(TaskItem.self, from: Data(Self.running.utf8)))
        #expect(desk.task("c")?.status == .running && desk.tasks.isEmpty && desk.bots.busy(among: []) == ["b"])
        await desk.bots.refresh()
        #expect(desk.bots.busy(among: []).isEmpty)
    }

    @Test func 正文只读新长出来的那截() async {
        let (mac, _, model) = await talk(["/tasks/c": Self.running])
        #expect(await mac.seen.contains("/sessions/s/output?have="))
        await mac.forget()
        await mac.put("/sessions/s/output", Self.text("还有一句。\n", keep: "你好。\n".utf8.count, cursor: "2.b"))
        await model.pull(all: true)
        #expect(await mac.seen.contains("/sessions/s/output?have=1.a"))
        #expect(model.lines.contains { if case .block(_, let source) = $0.content { source == "你好。\n还有一句。" } else { false } }, "\(model.lines)")
        // 电脑上改写过：从头给的，手上的不留。
        await mac.put("/sessions/s/output", Self.text("重来。\n", cursor: "3.c"))
        await model.pull(all: true)
        #expect(model.lines.contains { if case .block(_, let source) = $0.content { source == "重来。" } else { false } })
        // 老电脑给的是整份纯文字。
        await mac.put("/sessions/s/output", "老的整份", plain: true)
        await model.pull(all: true)
        #expect(model.lines.contains { if case .block(_, let source) = $0.content { source == "老的整份" } else { false } })
        // 哪怕那段文字自己长得像一截。
        let odd = Self.text("一截", keep: 7)
        await mac.put("/sessions/s/output", odd, plain: true)
        await model.pull(all: true)
        #expect(model.problem == nil && model.lines.contains { if case .block(_, let source) = $0.content { source == odd } else { false } })
    }

    private static func note(_ kind: String, _ text: String) -> String { "\u{1e}{\"t\":\"system\",\"text\":\"\(text)\",\"notice\":{\"kind\":\"\(kind)\"}}\n" }

    @Test func 压缩不是没发出去等压完再收走那句话() async throws {
        let (mac, _, model) = await talk(["POST /tasks/c/reply": #"{"started":false,"contextCommand":"compact","pending":true,"text":"正在压缩"}"#, "/bots/b/context": #"{"compacting":true}"#])
        model.draft = "/compact 接口"
        #expect(await model.send() == nil)
        #expect(model.draft.isEmpty && model.echo == nil && model.commandResult == Markdown.parse("正在压缩"))
        // 这会儿来了别的记录，不是压完了。
        await mac.put("/sessions/s/output", Self.text("你好。\n" + Self.note("receipt", "哨兵停了")))
        await model.pull(all: true)
        #expect(model.commandResult != nil, "还没压完")
        await mac.fail("/bots/b/context", 500)
        await model.pull(all: true)
        #expect(model.commandResult != nil, "没问到，接着等")
        await mac.fail("/bots/b/context", nil)
        await mac.put("/bots/b/context", #"{"compacting":false}"#)
        await mac.put("/sessions/s/output", Self.text("你好。\n" + Self.cut))
        await model.pull(all: true)
        #expect(model.commandResult == nil && model.lines.last?.content == .bot(.cut("较早的对话已压缩")))
        // 没压成的也算了结：为什么，会话里有一句。
        await mac.put("/sessions/s/output", Self.text("你好。\n" + Self.cut + Self.note("alert", "没有可压缩的较早对话")))
        model.draft = "/compact"
        #expect(await model.send() == nil && model.commandResult == nil)
        await mac.forget()
        await model.pull(all: true)
        #expect(await mac.seen.contains("/bots/b/context") == false, "没在压就不问")
        await mac.put("/sessions/s/output", Self.text("你好。\n" + Self.cut))
        await model.pull(all: true)
        // 清空当场就有那条线，不再说一句。
        await mac.put("POST /tasks/c/reply", #"{"started":false,"contextCommand":"clear","pending":false,"text":"上下文已清空"}"#)
        await mac.put("/sessions/s/output", Self.text("你好。\n" + Self.cut + Self.cut))
        model.draft = "/clear"
        #expect(await model.send() == nil && model.commandResult == nil)
        // 在忙的时候不让压：字放回来，说为什么。
        await mac.fail("POST /tasks/c/reply", 409, #"{"error":"Bot 正在回答"}"#)
        model.draft = "/compact"
        #expect(await model.send()?.message == "Bot 正在回答")
        #expect(model.draft == "/compact")
    }

    @Test func 点了名的话派给那个执行器() async throws {
        struct Sent: Decodable { var text: String; var agent: String? }
        let (mac, _, model) = await talk(["/agents": #"[{"id":"e","type":"codex","name":"x"}]"#, "POST /tasks/c/reply": "{}"])
        func sent() async throws -> Sent { try JSONDecoder().decode(Sent.self, from: Data(try #require(await mac.sent["POST /tasks/c/reply"]).utf8)) }
        model.draft = "@codex 修登录"
        #expect(await model.send() == nil)
        let first = try await sent()
        #expect(first.agent == "codex" && first.text == "修登录")
        await mac.forget()
        model.draft = "没点名"
        #expect(await model.send() == nil)
        let second = try await sent()
        #expect(second.agent == nil && second.text == "没点名")
        #expect(await mac.seen.contains("/agents") == false)
        // 名单没问到：不猜，字放回来。
        await mac.fail("/agents", 500)
        model.draft = "@codex 再修"
        #expect(await model.send() != nil)
        #expect(model.draft == "@codex 再修")
        // 别的任务里照原样发。
        await mac.put("/tasks/t", #"{"id":"t","projectId":"p","title":"x","status":"done"}"#)
        await mac.put("POST /tasks/t/reply", "{}")
        let plain = TaskModel(id: "t", desk: model.desk)
        plain.draft = "@codex 修"
        #expect(await plain.send() == nil)
        #expect(await mac.sent["POST /tasks/t/reply"]?.contains("agent") == false)
    }

    @Test func 排着的几样怎么写怎么撤() async throws {
        let queue = #"[{"id":"1","text":"【派出的任务有了结果】送进对话时展开。","mode":"queued","origin":"bot-wake"},{"id":"2","text":"现在\n要做的事：汇总","mode":"queued","origin":"bot-schedule:s:1"},{"id":"3","text":"盯到了","mode":"queued","origin":"monitor:m"},{"id":"4","text":"接着修","mode":"queued","agent":"codex"}]"#
        let (_, _, model) = await talk(["/tasks/c/scheduled-messages": queue])
        #expect(model.pending.map(\.shown) == ["派出的任务有了结果", "汇总", "盯到了", "接着修"])
        #expect(model.pending.map(\.forBot) == [true, true, false, false] && model.pending.map(\.fromMonitor) == [false, false, true, false])
        let last = try #require(model.pending.last)
        #expect(await model.cancel(last, keep: true) == nil)
        #expect(model.draft == "@codex 接着修", "点的名一起放回来")
    }

    // MARK: 话里提到的任务

    private static func item(_ id: String, _ title: String = "远") -> String { #"{"id":"\#(id)","projectId":"p","title":"\#(title)","body":"长"}"# }
    private func said(_ desk: Desk, _ id: String) -> String {
        switch desk.mention(id) {
        case .task(let task): task.displayTitle
        case .gone: "没了"
        case .asking: "…"
        }
    }
    /// 提到三条：列表里有的、单独才问得到的、没了的。
    private func mentions() async -> (mac: FakeMac, desk: Desk, model: TaskModel) {
        let mac = FakeMac(["/bots": Self.bots, "/tasks": "[\(Self.item("t", "近"))]", "/tasks/c": Self.done, "/tasks/c/sessions": Self.sessions, "/tasks/far": Self.item("far"), "/sessions/s/output": Self.text("[[task:t]] [[task:far]] [[task:gone]]\n")])
        await mac.fail("/tasks/gone", 404)
        let desk = Desk(api: API(client: Client(base: "http://mac", transport: { try await mac.answer($0) })))
        let model = TaskModel(id: "c", desk: desk, bot: true)
        await model.refresh()
        return (mac, desk, model)
    }

    @Test func 话里提到的任务没在列表里的单独问() async {
        let (mac, desk, model) = await mentions()
        #expect(model.mentioned == ["t", "far", "gone"])
        #expect(["t", "far", "gone"].map { said(desk, $0) } == ["近", "远", "没了"] && desk.strays.found["far"]??.body == nil)
        await mac.forget()
        await desk.strays.seek(model.mentioned, besides: desk.tasks)
        #expect(await mac.seen == ["/tasks/far"], "列表里有的不问；没了的平时不再问，还在的每回都核")
    }

    @Test(arguments: [403, 404]) func 问到过的后来没了就不能点了(_ status: Int) async {
        let (mac, desk, model) = await mentions()
        await mac.fail("/tasks/far", status)
        await desk.strays.seek(model.mentioned, besides: desk.tasks)
        #expect(said(desk, "far") == "没了", "不用人刷新")
        // 又看得见了：刷新就回来。
        await mac.fail("/tasks/far", nil)
        await model.refresh()
        #expect(said(desk, "far") == "远")
        await mac.fail("/tasks/far", status)
        await model.refresh()
        #expect(said(desk, "far") == "没了")
    }

    @Test func 任务页上说没了话里跟着没() async {
        let (mac, desk, _) = await mentions()
        await mac.fail("/tasks/far", 404)
        await TaskModel(id: "far", desk: desk).refresh()
        #expect(said(desk, "far") == "没了")
        // 在这部手机上删的也一样。
        desk.drop(task: "t")
        #expect(said(desk, "t") == "没了")
    }

    @Test func 列表里原来有后来没了不拿以前问来的顶() async {
        let (mac, desk, _) = await mentions()
        await mac.put("/tasks", "[\(Self.item("t", "近")),\(Self.item("far", "改了名"))]")
        await desk.refresh()
        #expect(said(desk, "far") == "改了名")
        await mac.put("/tasks", "[]")
        await desk.refresh()
        #expect(said(desk, "far") == "没了" && said(desk, "t") == "没了")
        // 又回到列表里，不用另外问。
        await mac.put("/tasks", "[\(Self.item("t", "近"))]")
        await desk.refresh()
        #expect(said(desk, "t") == "近")
    }

    @Test func 先问后到的盖不掉后来知道的没了() async {
        let (mac, desk, model) = await mentions()
        await mac.hold("/tasks/far")
        let late = Task { await desk.strays.seek(model.mentioned, besides: desk.tasks) }
        await mac.arrived("/tasks/far")
        desk.drop(task: "far")
        await mac.release("/tasks/far")
        await late.value
        #expect(said(desk, "far") == "没了")
    }

    @Test func 断线的时候照旧连上了从头核一遍() async {
        let (mac, desk, model) = await mentions()
        await mac.fail("/tasks", 500)
        await mac.fail("/tasks/far", 500)
        await desk.refresh()
        await desk.strays.seek(model.mentioned, besides: desk.tasks)
        #expect(desk.trouble != nil && said(desk, "far") == "远" && said(desk, "gone") == "没了", "没问到不等于没了")
        await mac.fail("/tasks", nil)
        await mac.fail("/tasks/far", 404)
        await mac.fail("/tasks/gone", nil)
        await mac.put("/tasks/gone", Self.item("gone", "回来了"))
        await desk.refresh()
        await desk.strays.seek(model.mentioned, besides: desk.tasks)
        #expect(said(desk, "far") == "没了" && said(desk, "gone") == "回来了")
    }

    @Test func 每回打开对话都重新核() async {
        let (mac, desk, model) = await mentions()
        for (status, title) in [(nil, "回来了"), (404, "没了"), (nil, "回来了")] as [(Int?, String)] {
            await mac.put("/tasks/gone", Self.item("gone", "回来了"))
            await mac.fail("/tasks/gone", status)
            let open = Task { await model.watch() }
            await settle { said(desk, "gone") == title }
            open.cancel()
            await open.value
        }
    }

    @Test func 只在计划书里提到的也问() async {
        let plan = #"{"cursor":"1","keep":0,"lines":0,"turns":[{"id":"2026-12-30T10:00:00.000Z","sessionId":"s","segments":[0],"endedAt":"2026-12-30T10:05:00.000Z","lines":[{"id":"l","chars":0,"text":"计划","plan":"先看 [[task:far]]"}]}]}"#
        let (_, desk, model) = await talk(["/tasks/c/process": plan, "/tasks/far": Self.item("far")])
        #expect(model.mentioned == ["far"], "\(model.lines)")
        await settle { said(desk, "far") == "远" }
    }

    @Test func 按天列派出去的任务状态听列表的() async {
        let (mac, desk) = await open(["/tasks": #"[{"id":"t","projectId":"p","title":"新名字","status":"running"}]"#, "/bots/b/dispatched": #"[{"day":"2026-12-30","tasks":[{"id":"t","projectId":"p","title":"旧","status":"done"},{"id":"u","projectId":"p","title":"只有这儿有","status":"done"}]}]"#])
        let days = BotDays(bot: "b", desk: desk)
        await days.load()
        #expect(days.days.first.map(days.rows)?.map(\.title) == ["新名字", "只有这儿有"])
        await mac.fail("/bots/b/dispatched", 500)
        await days.load()
        #expect(days.problem != nil && days.days.count == 1)
    }
}
