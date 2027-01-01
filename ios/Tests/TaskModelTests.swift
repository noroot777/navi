import Foundation
import Testing
@testable import NaviCore

/// 假的一台电脑：每条路径答什么由测试摆；答案在收到时就定了，`hold` 住的那条路径下一次先扣着不给。
actor FakeMac {
    private var bodies: [String: String]
    private var failing: [String: HTTPReply] = [:]
    private var held: Set<String> = []
    private var plain: Set<String> = []
    private var gates: [String: CheckedContinuation<Void, Never>] = [:]
    private(set) var seen: [String] = []
    private(set) var sent: [String: String] = [:]
    /// 带着请求号来的那几条，一条一个。
    private(set) var ids: [String] = []

    init(_ bodies: [String: String]) {
        self.bodies = ["/projects": #"[{"id":"p","name":"P"}]"#, "/tasks/t/review": #"{"rounds":[]}"#].merging(bodies) { $1 }
    }
    /// `plain` = 说明白了是纯文字。没说的看着像 JSON 就是 JSON。
    func put(_ path: String, _ body: String, plain: Bool = false) {
        bodies[path] = body
        if plain { self.plain.insert(path) } else { self.plain.remove(path) }
    }
    func drop(_ path: String) { bodies[path] = nil }
    func fail(_ path: String, _ status: Int?, _ body: String = #"{"error":"不行"}"#, recorded: Bool = false) {
        failing[path] = status.map { HTTPReply(status: $0, data: Data(body.utf8), recorded: recorded) }
    }
    func forget() { seen = [] }
    /// 下一条问 `path` 的先扣着。
    func hold(_ path: String) { held.insert(path) }
    func arrived(_ path: String) async { while gates[path] == nil { await Task.yield() } }
    func release(_ path: String) { gates.removeValue(forKey: path)?.resume() }

    func answer(_ request: URLRequest) async throws -> HTTPReply {
        let url = request.url!, path = String(url.path().dropFirst(4)), method = request.httpMethod ?? "GET"
        let line = method == "GET" ? path : "\(method) \(path)"
        seen.append(line + (url.query().map { "?\($0)" } ?? ""))
        if let body = request.httpBody { sent[line] = String(decoding: body, as: UTF8.self) }
        if let id = request.value(forHTTPHeaderField: "x-navi-request-id") { ids.append(id) }
        let data = Data((bodies[line] ?? (method == "GET" ? "[]" : "{}")).utf8)
        let reply = failing[line] ?? HTTPReply(status: 200, data: data, json: !plain.contains(line) && (try? JSONSerialization.jsonObject(with: data)) != nil)
        if held.remove(line) != nil { await withCheckedContinuation { gates[line] = $0 } }
        return reply
    }
}

@MainActor @Suite(.timeLimit(.minutes(1)))
struct TaskModelTests {
    private static func task(_ status: String = "done", body: String? = nil, more: String = "") -> String {
        #"{"id":"t","projectId":"p","title":"x","status":"\#(status)"\#(body.map { #","body":"\#($0)""# } ?? "")\#(more)}"#
    }
    private static let ended = #"[{"id":"s","role":"single","agentType":"claude","startedAt":"2026-12-30T10:00:00.000Z","endedAt":"2026-12-30T10:05:00.000Z"}]"#

    private func open(_ bodies: [String: String]) async -> (mac: FakeMac, desk: Desk, model: TaskModel) {
        let mac = FakeMac(["/tasks": "[\(Self.task())]", "/tasks/t": Self.task()].merging(bodies) { $1 })
        let desk = Desk(api: API(client: Client(base: "http://mac", transport: { try await mac.answer($0) })))
        let model = TaskModel(id: "t", desk: desk)
        await model.refresh()
        return (mac, desk, model)
    }

    /// 先发出去的一趟读取扣在路上，中间办成 `work`，再放它回来。
    private func late(_ mac: FakeMac, _ path: String, _ model: TaskModel, _ work: () async -> Void) async {
        await mac.hold(path)
        let old = Task { await model.refresh() }
        await mac.arrived(path)
        await work()
        await mac.release(path)
        await old.value
    }

    private func spoken(_ model: TaskModel) -> String {
        model.lines.compactMap { if case .block(_, let source) = $0.content { source } else { nil } }.joined(separator: "|")
    }

    @Test func 晚到的旧状态盖不掉新的() async {
        let asked = Self.task("paused", body: "旧正文", more: #","question":"旧问题""#)
        let (mac, desk, model) = await open(["/tasks": "[\(asked)]", "/tasks/t": asked])
        #expect(desk.task("t")?.question == "旧问题" && model.body?.text == "旧正文")
        await late(mac, "/tasks/t", model) {
            await mac.put("/tasks/t", Self.task("running", body: "新正文"))
            await mac.put("/tasks", "[\(Self.task("running"))]")
            await model.refresh()
        }
        #expect(desk.task("t")?.status == .running && desk.task("t")?.question == nil, "答过的那一问不会又冒出来")
        #expect(model.body?.text == "新正文")
    }

    @Test func 同一句话又问一遍是另一次提问() async throws {
        func asked(_ occurrence: String?) -> String {
            Self.task("paused", more: #","question":"继续吗？","questionOptions":["继续"]"# + (occurrence.map { #","questionOccurrence":"\#($0)""# } ?? ""))
        }
        let (mac, desk, model) = await open(["/tasks": "[\(asked("q:1"))]", "/tasks/t": asked("q:1")])
        let first = try #require(desk.task("t"))
        #expect(!model.hasAnswered(first))
        // 答完紧接着又问同一句，中间没有哪一趟读到过「没有问题」。
        await mac.put("/tasks", "[\(asked("q:2"))]")
        await mac.put("/tasks/t", asked("q:2"))
        #expect(await model.answer(Answer(first, ["继续"])) == nil)
        let sent = try #require(await mac.sent["POST /tasks/t/answer"])
        #expect(try JSONDecoder().decode([String: Loose].self, from: Data(sent.utf8))["questionOccurrence"]?.text == "q:1")
        let second = try #require(desk.task("t"))
        #expect(model.hasAnswered(first) && !model.hasAnswered(second), "新的那一次照样能答")
        #expect(Answer.draftKey(first, 0) != Answer.draftKey(second, 0), "上一次写了一半的不带过来")

        // 老电脑不说是哪一次。
        await mac.put("/tasks", "[\(asked(nil))]")
        await mac.put("/tasks/t", asked(nil))
        await model.refresh()
        let old = try #require(desk.task("t"))
        #expect(await model.answer(Answer(old, ["继续"])) == nil)
        #expect(!model.hasAnswered(old))
        #expect(await mac.sent["POST /tasks/t/answer"]?.contains("questionOccurrence") == false)
    }
    private struct Loose: Decodable {
        var text: String?
        init(from decoder: Decoder) throws { text = try? decoder.singleValueContainer().decode(String.self) }
    }

    @Test func 单条说没了也只认最近那次() async {
        let (mac, desk, model) = await open([:])
        await mac.fail("/tasks/t", 404)
        await late(mac, "/tasks/t", model) {
            await mac.fail("/tasks/t", nil)
            await model.refresh()
        }
        #expect(desk.task("t") != nil)
    }

    @Test func 取消了的不会被早先的读取带回来() async {
        let (mac, _, model) = await open([
            "/tasks": "[\(Self.task(more: #","scheduleId":"c""#))]", "/tasks/t": Self.task(more: #","scheduleId":"c""#),
            "/tasks/t/scheduled-messages": #"[{"id":"m","text":"别发了","mode":"queued"}]"#,
            "/tasks/t/monitors": #"[{"id":"w","status":"running","description":"盯着","command":"x"}]"#,
            "/tasks/t/schedule": #"{"kind":"cron","cron":"0 9 * * *","enabled":true}"#,
        ])
        #expect(model.pending.count == 1 && model.monitors.count == 1 && model.schedule != nil)
        await late(mac, "/tasks/t/scheduled-messages", model) {
            await mac.put("/tasks/t/scheduled-messages", "[]")
            #expect(await model.cancel(model.pending[0], keep: true) == nil)
        }
        #expect(model.pending.isEmpty && model.draft == "别发了", "撤回来的字不会又排一遍")
        await late(mac, "/tasks/t/monitors", model) {
            await mac.put("/tasks/t/monitors", "[]")
            #expect(await model.stop(model.monitors[0]) == nil)
        }
        #expect(model.monitors.isEmpty)
        await late(mac, "/tasks/t/schedule", model) {
            await mac.put("/tasks/t/schedule", "null")
            await mac.put("/tasks/t", Self.task())
            await mac.put("/tasks", "[\(Self.task())]")
            #expect(await model.unschedule() == nil)
        }
        #expect(model.schedule == nil)
        await mac.put("/tasks/t/scheduled-messages", #"[{"id":"n","text":"新的","mode":"queued"}]"#)
        await model.refresh()
        #expect(model.pending.map(\.id) == ["n"], "之后发的读取照常认")
    }

    @Test func 列表晚到的错不盖掉已经连上的() async {
        let (mac, desk, _) = await open([:])
        await mac.fail("/tasks", 409)
        await mac.hold("/tasks")
        let old = Task { await desk.refresh() }
        await mac.arrived("/tasks")
        await mac.fail("/tasks", nil)
        #expect(await desk.refresh() == nil)
        await mac.release("/tasks")
        #expect(await old.value == nil && desk.trouble == nil)
    }

    @Test func 整份名单和单条叠着来时各留最新的() {
        struct Item: Identifiable, Equatable { var id: String; var n: Int }
        var ledger = Ledger()
        var held = ledger.merge([Item(id: "a", n: 1), Item(id: "b", n: 1)], into: [], 1) ?? []
        #expect(ledger.land("a", 5) && ledger.land("c", 5) && ledger.land("b", 5))
        held = [Item(id: "a", n: 5), Item(id: "c", n: 5)]
        let older = ledger.merge([Item(id: "a", n: 3), Item(id: "b", n: 3), Item(id: "d", n: 3)], into: held, 3)
        #expect(older == [Item(id: "c", n: 5), Item(id: "a", n: 5), Item(id: "d", n: 3)], "改过的、新建的留着，删掉的不回来")
        #expect(ledger.merge([Item(id: "a", n: 2)], into: held, 2) == nil && !ledger.land("a", 4))
        #expect(ledger.merge([Item(id: "a", n: 6)], into: held, 6) == [Item(id: "a", n: 6)])
    }

    @Test func 命令写进会话的结果当场看得到() async {
        let (mac, _, model) = await open(["/tasks/t/sessions": Self.ended, "/sessions/s/output": "原来的话"])
        #expect(spoken(model) == "原来的话")
        await mac.put("POST /tasks/t/reply", #"{"command":true,"recorded":true,"text":"压缩好了"}"#)
        await mac.put("/sessions/s/output", "原来的话\\n\\n压缩好了".replacing("\\n", with: "\n"))
        model.draft = "/compact"
        #expect(await model.send() == nil)
        #expect(spoken(model).contains("压缩好了") && model.commandResult == nil && model.echo == nil, "会话那一行没变，正文也要重读")
        await mac.put("POST /tasks/t/reply", #"{"command":true,"recorded":false,"text":"用了 3%"}"#)
        model.draft = "/context"
        _ = await model.send()
        #expect(model.commandResult == Markdown.parse("用了 3%"))
    }

    @Test func 刚发的那句按凭据认回自己() async throws {
        func said(_ text: String, _ key: String? = nil) -> String { "\u{1e}{\"t\":\"user\",\"text\":\"\(text)\"\(key.map { ",\"clientKey\":\"\($0)\"" } ?? "")}" }
        let (mac, _, model) = await open(["/tasks/t/sessions": Self.ended, "/sessions/s/output": said("最早的", "z")])
        await mac.put("POST /tasks/t/reply", #"{"started":true}"#)
        model.draft = "接着做"
        #expect(await model.send() == nil)
        let sent = try #require(await mac.sent["POST /tasks/t/reply"])
        let key = try #require(try JSONDecoder().decode([String: String].self, from: Data(sent.utf8))["clientKey"])
        await mac.put("/sessions/s/output", [said("最早的", "z"), said("电脑上说的")].joined(separator: "\n"))
        await model.refresh()
        #expect(model.echo?.said.text == "接着做", "别处说了一句，不算它")
        await mac.put("/sessions/s/output", [said("最早的", "z"), said("电脑上说的"), said("接着做", key)].joined(separator: "\n"))
        await model.refresh()
        #expect(model.echo == nil)
        #expect(TaskModel.Echo(said: UserText("答"), after: 1).recorded(turns: 2, keys: ["z"]) && !TaskModel.Echo(said: UserText("答"), after: 1, key: "k").recorded(turns: 1, keys: []))
        #expect(TaskModel.Echo(said: UserText("老电脑"), after: 1, key: "k").recorded(turns: 2, keys: []), "老电脑不记凭据：多一句就是它")
    }

    @Test func 重读之前发出去的那趟不算数() async {
        let (mac, _, model) = await open(["/tasks/t/sessions": Self.ended, "/sessions/s/output": "旧"])
        await late(mac, "/sessions/s/output", model) {
            await mac.put("/sessions/s/output", "新")
            await model.refresh()
        }
        #expect(spoken(model) == "新")
        await mac.fail("/sessions/s/output", 500)
        await model.refresh()
        #expect(spoken(model) == "新" && model.problem != nil, "没读成：留着手上的，说一句")
    }

    @Test func 审查两处的记录都读得到() async throws {
        let run = #"{"id":"r1","reviewerName":"小审","createdAt":"2026-12-30T10:00:00.000Z","rounds":[{"round":1,"status":"failed","conclusion":"verify_failed","reportMarkdown":"有问题","screenshots":["a b.png"]}]}"#
        let old = #"{"rounds":[{"round":1,"where":"inline","reviewTaskStatus":"done","conclusion":"verified","reportMarkdown":"好","screenshots":[]}]}"#
        let free = Self.task(more: #","workflowMode":"free""#)
        let (mac, desk, model) = await open(["/tasks": "[\(free)]", "/tasks/t": free, "/tasks/t/review": old, "/tasks/t/free-workflow": #"{"reviews":[\#(run)]}"#])
        #expect(model.review.rounds.map(\.id) == ["1-inline", "r1:1"] && model.review.rounds.map(\.label) == ["已通过", "未通过"], "同是第 1 轮，分得清")
        await mac.forget()
        for round in model.review.rounds { _ = try await desk.api.screenshot("t", of: round, name: "a b.png") }
        #expect(await mac.seen == ["/tasks/t/review/file?name=a%20b.png&round=1", "/tasks/t/free-workflow/review-file?name=a%20b.png&round=1&run=r1"])

        // 一处没读成：另一处的照样在，没读成的那处留着上回的，并且说一句。
        await mac.fail("/tasks/t/free-workflow", 500)
        await mac.put("/tasks/t/review", old.replacing("verified", with: "verify_failed"))
        await model.refresh()
        #expect(model.review.rounds.map(\.label) == ["未通过", "未通过"] && model.review.problem != nil)
        let fresh = TaskModel(id: "t", desk: Desk(api: desk.api))
        await fresh.refresh()
        #expect(fresh.review.rounds.map(\.id) == ["1-inline"] && fresh.review.problem != nil)
        await mac.fail("/tasks/t/free-workflow", nil)
        await model.refresh()
        #expect(model.review.rounds.count == 2 && model.review.problem == nil)

        let (plain, _, other) = await open(["/tasks/t/review": old])
        #expect(other.review.rounds.count == 1)
        #expect(await !plain.seen.contains("/tasks/t/free-workflow"), "不是自由工作流的，去问会被回绝")
    }

    @Test func 建任务照按下那一刻的那一份() async throws {
        let (mac, desk, _) = await open([:])
        await mac.put("POST /tasks", Self.task("backlog"))
        let task = API.NewTask(projectId: "p", title: "x", body: "做这个", agentType: "claude", useWorktree: false)
        func steps(_ when: TaskOrder.When) async throws -> ([String], Notice?) {
            await mac.forget()
            let made = try await desk.place(TaskOrder(task: task, when: when))
            #expect(made.task.id == "t")
            return (await mac.seen, made.notice)
        }
        #expect(try await steps(.create) == (["POST /tasks"], nil))
        #expect(try await steps(.run) == (["POST /tasks", "POST /tasks/t/run"], nil))
        #expect(try await steps(.once(Instant.parse("2027-01-01T01:00:00Z")!)) == (["POST /tasks", "PUT /tasks/t/schedule"], nil))
        #expect(await mac.sent["PUT /tasks/t/schedule"]?.contains("2027-01-01T01:00:00") == true)
        #expect(try await steps(.cron("0 9 * * *")) == (["POST /tasks", "PUT /tasks/t/schedule"], nil))
        await mac.fail("POST /tasks/t/run", 500)
        #expect(try await steps(.run).1 == Notice("任务建好了，但没跑起来", "不行"), "任务已经在了，不让人再建一条")
        await mac.fail("POST /tasks", 400)
        await #expect(throws: APIError.self) { try await desk.place(TaskOrder(task: task, when: .run)) }
    }

    @Test func 排着队的也停得下来() throws {
        func move(_ status: String, _ more: String = "") throws -> TaskItem.Move? { try JSONDecoder().decode(TaskItem.self, from: Data(Self.task(status, more: more).utf8)).move }
        #expect(try move("queued") == .stop && move("running") == .stop && move("done") == nil && move("backlog") == .run("运行"))
        #expect(try move("paused") == .run("继续") && move("paused", #","question":"？""#) == nil && move("queued", #","archived":true"#) == nil)
    }

    private static func batch(_ mode: String = "parallel", paused: Bool = false, name: String = "组") -> String {
        #"{"id":"g","projectId":"p","name":"\#(name)","mode":"\#(mode)","paused":\#(paused)}"#
    }

    @Test func 改分组等电脑确认了才变() async {
        let (mac, desk, _) = await open(["/groups": "[\(Self.batch())]"])
        await mac.forget()
        await mac.hold("PATCH /groups/g")
        let first = Task { await desk.patch(batch: "g", name: "新名", mode: .serial) }
        await mac.arrived("PATCH /groups/g")
        #expect(desk.batches[0].mode == .parallel && desk.isMoving(.set, "g"), "没回音之前不当成改好了")
        guard case .busy = await desk.patch(batch: "g", mode: .parallel) else { Issue.record("上一笔没回音，后一笔不接"); return }
        #expect(await mac.seen.count { $0.hasPrefix("PATCH") } == 1)
        // 有了回音：应答里别的不收，早先发出去的读取也盖不回去。
        await mac.put("PATCH /groups/g", Self.batch("serial", name: "应答里的"))
        await mac.hold("/groups")
        let early = Task { _ = await desk.refresh() }
        await mac.arrived("/groups")
        await mac.put("/groups", "[\(Self.batch("serial", name: "新名"))]")
        await mac.release("PATCH /groups/g")
        guard case .done = await first.value else { Issue.record("存上了"); return }
        #expect(desk.batches[0].mode == .serial && desk.batches[0].name == "新名" && desk.moving.isEmpty)
        await mac.release("/groups")
        await early.value
        #expect(desk.batches[0].mode == .serial)
        // 没改成：照电脑上的，说为什么。
        await mac.fail("PATCH /groups/g", 500)
        #expect(await desk.patch(batch: "g", mode: .parallel).notice("分组没改成") == Notice("分组没改成", "不行"))
        #expect(desk.batches[0].mode == .serial && desk.moving.isEmpty)
    }

    @Test func 没等到回音就照电脑上的再读一遍() async {
        let mac = FakeMac(["/tasks": "[]", "/groups": "[\(Self.batch())]"])
        let desk = Desk(api: API(client: Client(base: "http://mac", transport: { request in
            let reply = try await mac.answer(request)
            if request.httpMethod == "PATCH" { throw URLError(.timedOut) }
            return reply
        })))
        await desk.refresh()
        await mac.put("/groups", "[\(Self.batch("serial"))]")
        #expect(await desk.patch(batch: "g", mode: .serial).notice("分组没改成")?.title == "没等到电脑回音", "不说成没办成")
        #expect(desk.batches[0].mode == .serial && desk.moving.isEmpty, "其实办成了，读得到")
        #expect(try! desk.api.client.request("POST", "/x").timeoutInterval == Client.writeTimeout)
    }

    @Test func 运行没回音暂停照样当场发得出去() async {
        let (mac, desk, _) = await open(["/groups": "[\(Self.batch(paused: true))]"])
        await mac.hold("POST /groups/g/run")
        let run = Task { await desk.run(batch: "g") }
        await mac.arrived("POST /groups/g/run")
        #expect(desk.batches[0].paused && desk.isMoving(.run, "g"), "没回音之前不当成已经在跑")
        await mac.put("/groups", "[\(Self.batch())]")
        await desk.refresh()
        #expect(!desk.batches[0].paused, "等着的时候照样看得到电脑上的变化")
        await mac.hold("POST /groups/g/pause")
        let pause = Task { await desk.pause(batch: "g") }
        await mac.arrived("POST /groups/g/pause")
        #expect(!desk.batches[0].paused && desk.isMoving(.pause, "g"), "也不当成已经停了")
        await mac.put("/groups", "[\(Self.batch(paused: true))]")
        await mac.release("POST /groups/g/pause")
        _ = await pause.value
        #expect(desk.batches[0].paused && !desk.isMoving(.pause, "g") && desk.isMoving(.run, "g"))
        await mac.release("POST /groups/g/run")
        _ = await run.value
        #expect(desk.batches[0].paused && desk.moving.isEmpty, "运行的回音晚到，不改回在跑")
    }

    @Test func 刚建好的不盖列表里更新的() async throws {
        let (_, desk, _) = await open(["/tasks": "[\(Self.task("running"))]", "/tasks/t": Self.task("running")])
        desk.add(try JSONDecoder().decode(TaskItem.self, from: Data(Self.task("backlog").utf8)))
        #expect(desk.tasks.map(\.status) == [.running])
    }

    @Test func 列表先到也不挡正文() async {
        let (mac, desk, model) = await open(["/tasks/t": Self.task(body: "旧正文")])
        await mac.put("/tasks/t", Self.task(body: "新正文"))
        await late(mac, "/tasks/t", model) { _ = await desk.refresh() }
        #expect(model.body?.text == "新正文")
    }
}
