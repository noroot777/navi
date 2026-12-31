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
        #expect(ReviewOrder(nil, reviewers: []) == nil)
        let fresh = try #require(ReviewOrder(try decode(Self.state()), reviewers: people))
        #expect(fresh.reviewerId == "r1" && fresh.check == .logic && fresh.retryLimit == 1 && fresh.note.isEmpty && fresh.runner == nil)
        #expect(ReviewOrder(try decode(Self.state(reviewer: "r2")), reviewers: people)?.reviewerId == "r2")
        #expect(ReviewOrder(try decode(Self.state(reviewer: "没了")), reviewers: people)?.reviewerId == "r1")

        let runs: ReviewRuns = try decode(Self.state(reserved: Self.reserved(), reviewer: "r2"))
        var order = try #require(ReviewOrder(runs, reviewers: people))
        #expect(order.reviewerId == "r2" && order.check == .syntax && order.retryLimit == 7 && order.note == "看看并发" && order.matches(runs.reservation))
        order.note = " 换一句 \n"
        let sent = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(order)) as? [String: Any])
        #expect(sent["note"] as? String == "换一句" && sent["checkMode"] as? String == "syntax" && sent["retryLimit"] as? Int == 7)
        #expect(sent["override"] as? [String: String] == ["agentType": "codex", "executorId": "e", "model": "gpt-9", "reasoningEffort": "high"], "改别的不丢掉电脑上换的执行器")
        #expect(!order.matches(runs.reservation))
        order.reviewerId = "r1"
        #expect(order.runner == nil, "换执行器是相对那位审查者说的")
        order.reviewerId = "r2"
        #expect(order.runner?.model == "gpt-9")
    }

    // MARK: 派出去

    /// `lost` 里的那几条：电脑办了（先换上 `after`），回音没到。
    private actor Line {
        var lost: Set<String> = []
        var after: [String: String] = [:]
        func lose(_ line: String, _ after: [String: String] = [:]) { lost.insert(line); self.after = after }
        func restore() { lost = [] }
        func drops(_ request: URLRequest) -> [String: String]? { lost.contains("\(request.httpMethod!) \(request.url!.path().dropFirst(4))") ? after : nil }
    }

    private func open(_ state: String, task: String = Self.task(), _ more: [String: String] = [:]) async -> (mac: FakeMac, line: Line, model: TaskModel) {
        let mac = FakeMac(["/tasks": "[\(task)]", "/tasks/t": task, "/tasks/t/free-workflow": state, "/reviewer-profiles": Self.reviewers].merging(more) { $1 }), line = Line()
        let desk = Desk(api: API(client: Client(base: "http://mac", transport: { request in
            let reply = try await mac.answer(request)
            if let after = await line.drops(request) {
                for (path, body) in after { await mac.put(path, body) }
                throw URLError(.networkConnectionLost)
            }
            return reply
        })))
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
        let order = try #require(try await board.draft()).order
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
        var order = try #require(try await board.draft()).order
        order.note = "看看并发"
        order.retryLimit = 3
        await mac.fail(Self.post, 409)
        await mac.put("/tasks/t", Self.task("running"))
        await board.send(order)
        #expect(board.said == Notice("审查没派出去", "不行") && board.landed == 0 && board.sending == nil)
        #expect(board.entry?.label == "预约审查", "电脑上已经在跑了，重读回来")
        #expect(try await board.draft()?.order == order, "再打开接着填")
        await mac.put(Self.put, Self.state(reserved: Self.reserved(), reviewer: "r2"))
        await mac.put(Self.path, Self.state(reserved: Self.reserved(), reviewer: "r2"))
        await board.send(order)
        #expect(await count(mac, Self.put) == 1 && board.landed == 1 && board.entry?.armed == true && board.entry?.label == "调整预约审查")
        #expect(try await board.draft()?.order.note == "看看并发" && board.runs?.reservation.retryLimit == 7)
    }

    @Test func 没等到回音先重读再说() async throws {
        let (mac, line, model) = await open(Self.state())
        let board = model.review
        let order = try #require(try await board.draft()).order
        // 其实派出去了。
        await line.lose(Self.post, [Self.path: Self.state(Self.run("a"))])
        await board.send(order)
        #expect(board.landed == 1 && board.said == nil && board.sending == nil && board.rounds.count == 1)

        // 没派出去，而且一时也读不到：读到之前不放开。
        let (second, cut, other) = await open(Self.state())
        let desk = other.review
        await cut.lose(Self.post)
        await cut.lose("GET \(Self.path)")
        await desk.send(order)
        #expect(desk.sending?.checking == true && desk.landed == 0 && desk.said == nil)
        await desk.send(order)
        await desk.recheck()
        await desk.load()
        #expect(desk.problem != nil)
        #expect(await count(second, Self.post) == 1 && desk.sending != nil, "不知道办成没有，不许再点")
        await cut.restore()
        await desk.recheck()
        #expect(desk.sending == nil && desk.landed == 0 && desk.said?.title == "审查没派出去" && desk.entry?.enabled == true)
        #expect(desk.problem == nil, "读到了，那句「没读全」不留着")
        #expect(await count(mac, Self.post) == 1)
    }

    @Test func 约着的能改能取消() async throws {
        let running = Self.task("running")
        let (mac, line, model) = await open(Self.state(reserved: Self.reserved(), reviewer: "r2"), task: running)
        let board = model.review
        var order = try #require(try await board.draft()).order
        order.note = "换一句"
        // 改上了，回音没到。
        await line.lose(Self.put, [Self.path: Self.state(reserved: Self.reserved("换一句"), reviewer: "r2")])
        await board.send(order)
        #expect(board.landed == 1 && board.runs?.reservation.note == "换一句")
        await mac.fail(Self.drop, 409)
        await board.cancelReservation()
        #expect(board.said == Notice("预约没取消", "不行") && board.entry?.armed == true)
        await mac.fail(Self.drop, nil)
        await mac.put(Self.drop, Self.state())
        await mac.put(Self.path, Self.state())
        await board.cancelReservation()
        #expect(board.said == nil && board.entry?.armed == false && board.entry?.label == "预约审查" && board.landed == 1)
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

        await mac.put("/tasks/t", Self.task())
        await model.refresh()
        #expect(board.entry?.repair == "a:1")
        await line.lose(Self.fix)
        await board.repair()
        #expect(board.said?.title == "没能开始修复" && board.sending == nil && board.entry?.repair == "a:1")
    }

    @Test func 停在检查点只能约() async throws {
        let (_, _, model) = await open(Self.state(), task: Self.task("paused", #","resumePrompt":"接着做""#))
        #expect(model.review.entry?.label == "预约审查")
        let (_, _, none) = await open(Self.state(), ["/reviewer-profiles": "[]"])
        #expect(try await none.review.draft() == nil, "一位审查者都没有")
        let (mac, _, plain) = await open(Self.state(), task: #"{"id":"t","projectId":"p","title":"x","status":"done"}"#)
        #expect(plain.review.entry == nil)
        #expect(await !mac.seen.contains(Self.path))
    }
}
