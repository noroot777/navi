import Foundation
import Testing
@testable import NaviCore

@MainActor @Suite(.timeLimit(.minutes(1)))
struct ReviewTests {
    struct Entry: Decodable, Equatable { var label: String; var reserves: Bool; var armed: Bool; var enabled: Bool; var repair: String? }
    struct Sample: Decodable {
        var task: TaskItem
        var hold: TaskHold
        var state: ReviewRuns?
        var entry: Entry?
        enum CodingKeys: CodingKey { case task, state, entry }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            task = try c.decode(TaskItem.self, forKey: .task)
            hold = try c.decode(TaskHold.self, forKey: .task)
            state = try c.decodeIfPresent(ReviewRuns.self, forKey: .state)
            entry = try c.decodeIfPresent(Entry.self, forKey: .entry)
        }
    }
    struct Samples: Decodable { var maxRetries: Int; var entries: [Sample] }

    @Test func 入口和电脑上一样() throws {
        let rules = try SharedRules.load().reviewing
        #expect(rules.maxRetries == ReviewOrder.maxRetries)
        #expect(rules.entries.count > 1000 && rules.entries.contains { $0.entry?.repair != nil } && rules.entries.contains { $0.entry == nil })
        for (index, sample) in rules.entries.enumerated() {
            let mine = ReviewEntry(sample.task, hold: sample.hold, runs: sample.state).map { Entry(label: $0.label, reserves: $0.reserves, armed: $0.armed, enabled: $0.enabled, repair: $0.repair) }
            #expect(mine == sample.entry, "第 \(index) 条：\(sample.task.status) \(sample.task.stage?.rawValue ?? "-") \(sample.state?.reviews.map(\.status) ?? [])")
        }
    }

    // MARK: 填的那一份

    private static let reviewers = #"[{"id":"r1","name":"小审"},{"id":"r2","name":"老审"}]"#
    private static let runner = #"{"agentType":"codex","executorId":"e","model":"gpt-9","reasoningEffort":"high"}"#
    private static func state(_ reviews: String = "", reserved: String? = nil, reviewer: String? = nil) -> String {
        #"{"reviews":[\#(reviews)],"selectedReviewerId":\#(reviewer.map { "\"\($0)\"" } ?? "null"),"workspaceFingerprint":"v","reviewReservation":\#(reserved ?? #"{"armed":false,"override":null}"#)}"#
    }
    private static func reserved(_ note: String = "看看并发", limit: Int = 7) -> String {
        #"{"armed":true,"reviewerId":"r2","checkMode":"syntax","retryLimit":\#(limit),"note":"\#(note)","override":\#(runner),"runId":null}"#
    }
    private static func run(_ id: String, _ status: String = "reviewing") -> String {
        let verdict = status == "stopped" ? #""status":"failed","conclusion":"verify_failed""# : #""status":"reviewing","conclusion":null"#
        return #"{"id":"\#(id)","reviewerName":"小审","status":"\#(status)","currentRound":1,"retryLimit":1,"createdAt":"2026-12-30T10:00:00.000Z","rounds":[{"round":1,\#(verdict),"reviewedFingerprint":"v","reportMarkdown":""}]}"#
    }
    private static func task(_ status: String = "done", _ more: String = "") -> String { #"{"id":"t","projectId":"p","title":"x","status":"\#(status)","workflowMode":"free"\#(more)}"# }
    private func decode<T: Decodable>(_ text: String) throws -> T { try JSONDecoder().decode(T.self, from: Data(text.utf8)) }

    @Test func 打开先填上次的设置() throws {
        let people: [Reviewer] = try decode(Self.reviewers)
        #expect(ReviewOrder().reviewerId.isEmpty)
        let fresh = ReviewOrder(try decode(Self.state()), reviewers: people)
        #expect(fresh.reviewerId == "r1" && fresh.check == .logic && fresh.retryLimit == 1 && fresh.note.isEmpty && fresh.runner == nil)
        #expect(ReviewOrder(try decode(Self.state(reviewer: "r2")), reviewers: people).reviewerId == "r2")
        #expect(ReviewOrder(try decode(Self.state(reviewer: "没了")), reviewers: people).reviewerId == "r1")

        let runs: ReviewRuns = try decode(Self.state(reserved: Self.reserved(), reviewer: "r2"))
        var order = ReviewOrder(runs, reviewers: people)
        #expect(order.reviewerId == "r2" && order.check == .syntax && order.retryLimit == 7 && order.note == "看看并发")
        order.note = " 换一句 \n"
        let sent = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(order)) as? [String: Any])
        #expect(sent["note"] as? String == "换一句" && sent["checkMode"] as? String == "syntax" && sent["retryLimit"] as? Int == 7)
        #expect(sent["override"] as? [String: String] == ["agentType": "codex", "executorId": "e", "model": "gpt-9", "reasoningEffort": "high"], "改别的不丢掉电脑上换的执行器")
        order.reviewerId = "r1"
        #expect(order.runner == nil, "换执行器是相对那位审查者说的")
        order.reviewerId = "r2"
        #expect(order.runner?.model == "gpt-9")
    }

    // MARK: 派出去

    /// 断线：`lost` 里的那几条回音到不了；`drop` 里的压根没到电脑。
    private actor Line {
        var lost: Set<String> = [], dropped: Set<String> = []
        func lose(_ line: String) { lost.insert(line) }
        func drop(_ line: String) { dropped.insert(line) }
        func restore() { lost = []; dropped = [] }
        func has(_ request: URLRequest) -> (lost: Bool, dropped: Bool) {
            let line = "\(request.httpMethod!) \(request.url!.path().dropFirst(4))"
            return (lost.contains(line), dropped.contains(line))
        }
    }

    private func open(_ state: String, task: String = Self.task(), _ more: [String: String] = [:], ran: @escaping () -> Void = {}) async -> (mac: FakeMac, line: Line, model: TaskModel) {
        let mac = FakeMac(["/tasks": "[\(task)]", "/tasks/t": task, "/tasks/t/free-workflow": state, "/reviewer-profiles": Self.reviewers].merging(more) { $1 }), line = Line()
        let desk = Desk(api: API(client: Client(base: "http://mac", transport: { request in
            let cut = await line.has(request)
            if cut.dropped { throw URLError(.networkConnectionLost) }
            let reply = try await mac.answer(request)
            if cut.lost { throw URLError(.networkConnectionLost) }
            return reply
        })), ran: ran)
        let model = TaskModel(id: "t", desk: desk)
        await model.refresh()
        return (mac, line, model)
    }
    private static let post = "POST /tasks/t/free-workflow/review", put = "PUT /tasks/t/free-workflow/review-reservation", drop = "DELETE /tasks/t/free-workflow/review-reservation"
    private static let fix = "POST /tasks/t/free-workflow/review/repair", path = "/tasks/t/free-workflow"
    private func count(_ mac: FakeMac, _ line: String) async -> Int { await mac.seen.count { $0 == line } }

    @Test func 派出去当场看得到还只派一次() async throws {
        let (mac, _, model) = await open(Self.state())
        let board = model.review
        #expect(board.entry?.label == "派审查" && board.rounds.isEmpty)
        let order = try await board.draft().order
        await mac.put(Self.post, Self.state(Self.run("a")))
        await mac.hold(Self.post)
        let first = Task { await board.send(order) }
        await mac.arrived(Self.post)
        #expect(board.sending?.act == .dispatch)
        await board.send(order)
        await mac.put(Self.path, Self.state(Self.run("a")))
        await mac.release(Self.post)
        await first.value
        #expect(await count(mac, Self.post) == 1 && board.landed == 1 && board.sending == nil && board.said == nil)
        #expect(board.rounds.map(\.label) == ["审查中"] && board.entry?.label == "审查中 1/2" && board.entry?.enabled == false)
        await board.send(order)
        #expect(await count(mac, Self.post) == 1, "在审的时候不再派")
    }

    @Test func 被回绝就照原话说填的还在() async throws {
        let (mac, _, model) = await open(Self.state())
        let board = model.review
        var order = try await board.draft().order
        order.note = "看看并发"
        order.retryLimit = 3
        await mac.fail(Self.post, 409)
        await mac.put("/tasks/t", Self.task("running"))
        await board.send(order)
        #expect(board.said == Notice("审查没派出去", "不行") && board.landed == 0 && board.sending == nil)
        #expect(board.entry?.label == "预约审查", "电脑上已经在跑了，重读回来")
        #expect(try await board.draft().order == order, "再打开接着填")
        await mac.put(Self.put, Self.state(reserved: Self.reserved(), reviewer: "r2"))
        await mac.put(Self.path, Self.state(reserved: Self.reserved(), reviewer: "r2"))
        await board.send(order)
        #expect(await count(mac, Self.put) == 1 && board.landed == 1 && board.entry?.armed == true && board.entry?.label == "调整预约审查")
        #expect(try await board.draft().order.note == "看看并发" && board.runs?.reservation.retryLimit == 7)
    }

    @Test func 没等到回音拿同一个号再问() async throws {
        // 其实派出去了：再问一次，电脑把当时的答复再说一遍。
        let (mac, line, model) = await open(Self.state(), [Self.post: Self.state(Self.run("a"))])
        let board = model.review
        let order = try await board.draft().order
        await line.lose(Self.post)
        await board.send(order)
        #expect(board.sending?.checking == true && board.landed == 0 && board.said == nil)
        // 任务重读到了、看着还没办成，也不放开：那一条可能还在路上。
        await model.refresh()
        #expect(board.entry?.label == "派审查" && board.sending != nil)
        await board.send(order)
        await line.restore()
        await mac.put(Self.path, Self.state(Self.run("a")))
        await board.recheck()
        #expect(board.landed == 1 && board.said == nil && board.sending == nil && board.rounds.count == 1)
        let ids = await mac.ids
        #expect(ids.count == 3 && Set(ids).count == 1, "几次都是同一个号")

        // 问到的是回绝，这才放开；下一次点是新的一件。
        await mac.put(Self.path, Self.state())
        await model.refresh()
        await line.drop(Self.post)
        await line.lose("GET \(Self.path)")
        await board.send(order)
        await board.load()
        #expect(board.problem != nil && board.sending?.checking == true)
        await line.restore()
        await mac.fail(Self.post, 409)
        await board.recheck()
        #expect(board.sending == nil && board.landed == 1 && board.said == Notice("审查没派出去", "不行") && board.entry?.enabled == true)
        #expect(board.problem == nil, "读到了，那句「没读全」不留着")
        await mac.fail(Self.post, nil)
        await board.send(order)
        let all = await mac.ids
        #expect(board.landed == 2 && Set(all).count == 3)
    }

    @Test func 电脑自己说不准的和出了错的() async throws {
        let (mac, _, model) = await open(Self.state())
        let board = model.review
        let order = try await board.draft().order
        // 没记上账的 5xx（正在重启、隧道断了）：接着问。
        await mac.fail(Self.post, 503)
        await board.send(order)
        #expect(board.sending?.checking == true)
        // 办到一半重启了。
        await mac.fail(Self.post, 409, #"{"error":"先核对现状（如 get_task）","outcome":"unknown"}"#)
        await board.recheck()
        #expect(board.sending == nil && board.said?.title == "说不准办成没有" && board.said?.message.contains("get_task") == false)
        // 记了账的 5xx 是定论，再问还是它。
        await mac.fail(Self.post, 500, recorded: true)
        await board.send(order)
        #expect(board.sending == nil && board.said == Notice("审查没派出去", "不行"))
    }

    @Test func 离开这一页再回来接着问() async throws {
        let (mac, line, model) = await open(Self.state(), [Self.post: Self.state(Self.run("a"))])
        let order = try await model.review.draft().order
        var now = Date()
        model.review.clock = { now }
        await line.drop(Self.post)
        await model.review.send(order)
        let again = TaskModel(id: "t", desk: model.desk)
        #expect(again.review.sending?.checking == true, "回来还锁着")
        await line.restore()
        await again.review.recheck()
        #expect(again.review.landed == 1 && again.review.sending == nil)
        #expect(await mac.ids.count == 1)

        // 隔了很久才回来：照电脑上的说，不替人补办。
        await line.drop(Self.fix)
        await mac.put(Self.path, Self.state(Self.run("a", "stopped")))
        await again.refresh()
        await again.review.repair()
        #expect(again.review.sending?.checking == true)
        await line.restore()
        now += 3600
        await again.review.recheck()
        #expect(again.review.sending == nil && again.review.said?.title == "说不准办成没有" && again.review.entry?.repair == "a:1")
        #expect(await mac.ids.count == 1)
    }

    @Test func 审查者没了只换审查者() async throws {
        let (mac, _, model) = await open(Self.state())
        let board = model.review
        var order = try await board.draft().order
        order.note = "看看并发"
        order.retryLimit = 7
        order.check = .syntax
        await mac.fail(Self.post, 409)
        await mac.put("/reviewer-profiles", #"[{"id":"r2","name":"老审"}]"#)
        await board.send(order)
        let next = try await board.draft()
        #expect(next.order.reviewerId == "r2" && next.swapped == "老审" && next.order.note == "看看并发" && next.order.retryLimit == 7 && next.order.check == .syntax)
        // 一位都没有了，填的也还在；再建一位就接着用。
        await mac.put("/reviewer-profiles", "[]")
        let none = try await board.draft()
        #expect(none.reviewers.isEmpty && none.order.note == "看看并发" && none.swapped == nil)
        await mac.put("/reviewer-profiles", #"[{"id":"r3","name":"新审"}]"#)
        let back = try await board.draft()
        #expect(back.order.reviewerId == "r3" && back.swapped == "新审" && back.order.note == "看看并发")
    }

    @Test func 平时摆着哪几轮() throws {
        func shown(_ reviews: String...) throws -> [String] {
            ReviewRound.shown(older: nil, runs: try decode(Self.state(reviews.joined(separator: ",")))).filter(\.newest).map(\.id)
        }
        func at(_ hour: Int, _ run: String, merged: Bool = false) -> String {
            run.replacing("T10:", with: "T\(hour):").replacing(#""currentRound""#, with: (merged ? #""target":{"kind":"accepted_merge","mergeCommit":"abc"},"# : "") + #""currentRound""#)
        }
        let merged = at(11, Self.run("m", "stopped"), merged: true)
        #expect(try shown(merged, Self.run("a", "stopped")) == ["m:1"])
        #expect(try shown(at(12, Self.run("b")), merged, Self.run("a", "stopped")) == ["b:1"], "合并之后又派的一场，不让合并结果顶下去")
        #expect(try shown(at(12, Self.run("b", "stopped")), merged) == ["b:1"])
        #expect(try shown() == [])
    }

    @Test func 约着的能改能取消() async throws {
        func version(_ state: String, _ version: String) -> String { state.replacing(#""reviews""#, with: #""reviewReservationVersion":"\#(version)","reviews""#) }
        let first = version(Self.state(reserved: Self.reserved(), reviewer: "r2"), "v1")
        let (mac, line, model) = await open(first, task: Self.task("running"))
        let board = model.review
        var order = try await board.draft().order
        order.note = "换一句"
        // 填着的时候别处改过：存的是「照 v1 改」，让电脑去认。
        await mac.put(Self.path, version(Self.state(reserved: Self.reserved("别处改的"), reviewer: "r2"), "v2"))
        await model.refresh()
        await mac.fail(Self.put, 409)
        await board.send(order)
        #expect(await mac.sent[Self.put]?.contains(#""version":"v1""#) == true)
        #expect(board.said?.title == "审查没约上" && board.runs?.reservation.note == "别处改的")
        // 说清了还要存，就照刚看到的那一版改。改上了，回音丢了一次。
        await mac.fail(Self.put, nil)
        let changed = version(Self.state(reserved: Self.reserved("换一句"), reviewer: "r2"), "v3")
        await mac.put(Self.put, changed)
        await line.lose(Self.put)
        await board.send(order)
        await line.restore()
        await mac.put(Self.path, changed)
        await board.recheck()
        #expect(await mac.sent[Self.put]?.contains(#""version":"v2""#) == true)
        #expect(board.landed == 1 && board.runs?.reservation.note == "换一句")
        await mac.fail(Self.drop, 409)
        await board.cancelReservation()
        #expect(await mac.sent[Self.drop] == #"{"version":"v3"}"#)
        #expect(board.said == Notice("预约没取消", "不行") && board.entry?.armed == true)
        await mac.fail(Self.drop, nil)
        await mac.put(Self.drop, Self.state())
        await mac.put(Self.path, Self.state())
        await board.cancelReservation()
        #expect(board.said == nil && board.entry?.armed == false && board.entry?.label == "预约审查" && board.landed == 1)
        // 从没约过也说出来，不写就成了不核对。
        await mac.put(Self.put, first)
        await board.send(try await board.draft().order)
        #expect(await mac.sent[Self.put]?.contains(#""version":null"#) == true)
    }

    @Test func 按意见修复只发一次() async throws {
        let failed = Self.state(Self.run("a", "stopped"))
        let (mac, line, model) = await open(failed)
        let board = model.review
        #expect(board.entry?.repair == "a:1" && board.rounds.last?.id == "a:1")
        await mac.put(Self.fix, failed)
        await mac.hold(Self.fix)
        let first = Task { await board.repair() }
        await mac.arrived(Self.fix)
        await board.repair()
        await mac.put("/tasks/t", Self.task("running"))
        await mac.release(Self.fix)
        await first.value
        #expect(await count(mac, Self.fix) == 1 && board.sending == nil && board.said == nil && board.entry?.repair == nil)

        // 回音丢了：任务没在跑也不当成没办成，它可能已经修完了。
        await mac.put("/tasks/t", Self.task())
        await model.refresh()
        #expect(board.entry?.repair == "a:1")
        await line.lose(Self.fix)
        await board.repair()
        #expect(board.said == nil && board.sending?.checking == true)
        await line.restore()
        await board.recheck()
        #expect(board.said == nil && board.sending == nil)
        let ids = await mac.ids
        #expect(Set(ids).count == 2)
    }

    @Test func 真跑起来的才叫一声() async throws {
        var runs = 0
        let (mac, line, model) = await open(Self.state(), ran: { runs += 1 })
        let board = model.review, order = try await board.draft().order
        await mac.fail(Self.post, 409)
        await board.send(order)
        #expect(runs == 0, "被回绝的没跑起来")
        await mac.fail(Self.post, nil)
        await mac.put(Self.post, Self.state())
        await line.lose(Self.post)
        await board.send(order)
        #expect(runs == 0 && board.sending?.checking == true)
        await line.restore()
        await board.recheck()
        #expect(runs == 1 && board.landed == 1)

        let failed = Self.state(Self.run("a", "stopped"))
        await mac.put(Self.path, failed)
        await mac.put(Self.fix, failed)
        await model.refresh()
        await mac.put("/tasks/t", Self.task("running"))
        await board.repair()
        #expect(runs == 2)
        await mac.put(Self.put, Self.state(reserved: Self.reserved()))
        await board.send(order)
        #expect(await count(mac, Self.put) == 1 && runs == 2, "约上的还没开跑")
    }

    @Test func 停在检查点只能约() async throws {
        let (_, _, model) = await open(Self.state(), task: Self.task("paused", #","resumePrompt":"接着做""#))
        #expect(model.review.entry?.label == "预约审查")
        let (_, _, none) = await open(Self.state(), ["/reviewer-profiles": "[]"])
        #expect(try await none.review.draft().reviewers.isEmpty, "一位审查者都没有")
        let (mac, _, plain) = await open(Self.state(), task: #"{"id":"t","projectId":"p","title":"x","status":"done"}"#)
        #expect(plain.review.entry == nil)
        #expect(await !mac.seen.contains(Self.path))
    }
}
