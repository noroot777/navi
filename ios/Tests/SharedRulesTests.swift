import CryptoKit
import Foundation
import Testing
@testable import NaviCore
@testable import NaviShared

// 样本和答案由 ios/scripts/samples.mjs 拿 TypeScript 那边的实现现场算出来：两边改漏一处，对应那条就红。
struct SharedRules: Decodable {
    struct Word: Decodable, Equatable { var text: String; var tone: String }
    struct Status: Decodable {
        var task: TaskItem
        var workers: [TaskItem]
        var mark: String?
        var words: [Word]
        var brief: [Word]
        var accept: Bool
        var command: Bool
    }
    struct Shape: Decodable, Equatable { var key: String; var all: [String]; var shown: [String] }
    struct List: Decodable { var now: String; var tasks: [TaskItem]; var recent: [Shape]; var loose: Shape }
    struct Session: Decodable { var text: String; var segments: [Transcript.Segment] }
    struct Text: Decodable { var text: String; var value: String? }
    struct Attachments: Decodable { var text: String; var body: String; var paths: [String] }
    struct Attached: Decodable { var path: String; var uploads: String?; var name: String; var uploaded: String?; var image: Bool }
    struct Asked: Decodable { var question: String?; var options: [String]?; var items: [QuestionItem]?; var answers: [String]; var key: String; var text: String }
    struct Shown: Decodable, Equatable {
        var key: String; var runId: String?; var round: Int; var title: String; var reviewer: String?; var verdict: String; var label: String
        var report: String; var missing: String; var said: String?; var screenshots: [String]; var expired: Int
    }
    struct Reviews: Decodable { var old: OlderReviews; var free: ReviewRuns?; var shown: [Shown] }
    struct Levels: Decodable { var type: String; var model: String?; var probed: [String: [String]]?; var levels: [String] }

    struct Push: Decodable {
        struct Note: Decodable { var content: String; var title: String; var task: String?; var machine: String?; var bot: Bool }
        /// 封的时候用的那部手机的私钥。
        var key: String
        var notes: [Note]
    }

    var status: [Status]
    var reviews: [Reviews]
    var reviewing: ReviewTests.Samples
    var lists: [List]
    var lineages: [LineageTests.Sample]
    var transcripts: [Session]
    var notes: [Text]
    var annotations: [Text]
    var attachments: [Attachments]
    var attached: [Attached]
    var efforts: [Levels]
    var asked: [Asked]
    var crons: [Text]
    var process: [ProcessTests.Sample]
    var push: Push

    static func load() throws -> SharedRules {
        let path = try #require(ProcessInfo.processInfo.environment["NAVI_SAMPLES"], "从 node ios/scripts/test-core.mjs 跑")
        return try JSONDecoder().decode(SharedRules.self, from: Data(contentsOf: URL(filePath: path)))
    }
}

struct SharedRulesTests {
    let rules: SharedRules
    init() throws { rules = try SharedRules.load() }

    @Test func 状态和电脑上说的一样() {
        #expect(rules.status.count > 1000)
        for sample in rules.status {
            let line = sample.task.statusLine(workers: sample.workers)
            let what = "\(sample.task.mode) \(sample.task.status) \(sample.task.stage?.rawValue ?? "-") \(sample.workers.map(\.status))"
            #expect(line.mark?.rawValue == sample.mark, "\(what)")
            #expect(line.words.map { .init(text: $0.text, tone: $0.tone.rawValue) } == sample.words, "\(what)")
            #expect(line.brief.map { .init(text: $0.text, tone: $0.tone.rawValue) } == sample.brief, "\(what)")
            #expect(sample.task.awaitsAcceptance(workers: sample.workers) == sample.accept, "\(what)")
            #expect(sample.task.needsYourCommand(workers: sample.workers) == sample.command, "\(what)")
        }
    }

    @Test func 历轮审查怎么排怎么说() {
        #expect(rules.reviews.flatMap(\.shown).count > 20)
        for sample in rules.reviews {
            #expect(ReviewRound.shown(older: sample.old, runs: sample.free).map {
                .init(key: $0.id, runId: $0.runId, round: $0.round, title: $0.title, reviewer: $0.reviewer, verdict: $0.verdict.rawValue, label: $0.label, report: $0.report, missing: $0.missing, said: $0.said, screenshots: $0.screenshots, expired: $0.expired)
            } == sample.shown)
        }
    }

    @Test func 答的是哪一问() {
        for sample in rules.asked {
            #expect(Answer.key(question: sample.question, options: sample.options ?? [], items: sample.items ?? []) == sample.key)
            #expect(Answer.format(sample.answers) == sample.text)
        }
    }

    @Test func 定时表达式写错了会说() {
        for sample in rules.crons { #expect(Cron.error(sample.text) == sample.value, "\(sample.text)") }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        let nine = Instant.parse("2026-12-30T09:05:00Z")!
        #expect(Rhythm.choices.dropLast().map { Cron.words($0.cron(at: nine, calendar: calendar)) } == ["每天 09:05", "工作日 09:05", "每周一 09:05", "每周二 09:05", "每周三 09:05", "每周四 09:05", "每周五 09:05", "每周六 09:05", "每周日 09:05"])
        #expect(Rhythm.choices.allSatisfy { Cron.error($0.cron(at: nine)) == nil } && Cron.words("*/30 * * * *") == "*/30 * * * *")
    }

    @Test func 列表的排序和收起() throws {
        for sample in rules.lists {
            let tree = TaskTree(sample.tasks, project: "p", now: try #require(Instant.parse(sample.now)))
            func shape(_ section: TaskTree.Section) -> SharedRules.Shape { .init(key: section.id, all: section.all.map(\.id), shown: section.shown(open: false).map(\.id)) }
            #expect(tree.byRecency.map(shape) == sample.recent)
            #expect(tree.byBatch([]).map(shape) == [sample.loose])
        }
    }

    @Test func 会话正文拆得一样() {
        for sample in rules.transcripts { #expect(Transcript.parse(sample.text) == sample.segments, "\(sample.text.debugDescription)") }
        for note in rules.notes { #expect(Transcript.askedQuestion(note.text) == note.value) }
        for batch in rules.annotations { #expect(Annotations.display(batch.text) == batch.value) }
    }

    @Test func 附件怎么摘出来叫什么取不取得到() {
        for sample in rules.attachments {
            let found = AttachmentText.parse(sample.text)
            #expect(found.body == sample.body && found.paths == sample.paths, "\(sample.text.debugDescription)")
        }
        for sample in rules.attached {
            let file = AttachedFile(sample.path, uploads: sample.uploads)
            #expect(file.name == sample.name && file.uploaded == sample.uploaded && file.image == sample.image, "\(sample.path) 在 \(sample.uploads ?? "-")")
        }
    }

    @Test func 智能水平的档位() {
        for sample in rules.efforts {
            #expect(Effort.levels(sample.type, model: sample.model, probed: sample.probed) == sample.levels, "\(sample.type) \(sample.model ?? "-") \(sample.probed == nil)")
        }
    }

    @Test func Hub封的通知解得开_认得出是哪条任务() throws {
        struct Payload: Decodable { var sealed: String }
        let key = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: #require(Data(base64Encoded: rules.push.key)))
        #expect(rules.push.notes.count == 4)
        for sample in rules.push.notes {
            #expect(sample.content.utf8.count <= 4096 && !sample.content.contains("修登录") && !sample.content.contains("小助手"), "外面看不到")
            let sealed = try JSONDecoder().decode(Payload.self, from: Data(sample.content.utf8)).sealed
            let content = try #require(PushContent(sealed: sealed, key: key))
            #expect(content.title == sample.title && !content.body.isEmpty)
            let note = PushNote(content.userInfo)
            #expect(note?.taskId == sample.task && note?.machineId == sample.machine && note?.fromBot ?? false == sample.bot, "\(content)")

            #expect(PushContent(sealed: sealed, key: .init()) == nil, "不是封给这部手机的")
            var bytes = try #require(Data(base64Encoded: sealed))
            bytes[bytes.count - 20] ^= 1
            #expect(PushContent(sealed: bytes.base64EncodedString(), key: key) == nil, "改过的")
            for junk in ["", "AAAA", "不是"] { #expect(PushContent(sealed: junk, key: key) == nil) }
        }
    }
}
