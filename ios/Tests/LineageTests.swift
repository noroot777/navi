import Foundation
import Testing
@testable import NaviCore

/// 派出去的任务怎么收、怎么数、往上带什么颜色：样本和答案由 ios/scripts/lineage-samples.mjs 拿电脑侧栏的实现现算。
struct LineageTests {
    struct Shape: Decodable, Equatable { var key: String; var all: [String]; var shown: [String]; var members: [String] }
    struct Below: Decodable, Equatable { var tone: String; var tip: String }
    struct Row: Decodable, Equatable { var id: String; var count: Int?; var below: Below?; var children: [String]; var parent: String? }
    struct Sample: Decodable { var now: String; var tasks: [TaskItem]; var recent: [Shape]; var batches: [Shape]; var rows: [Row] }

    private static let batches: [Batch] = decode(#"[{"id":"g1","projectId":"p","name":"一","createdAt":"2026-12-01T00:00:00Z"},{"id":"g2","projectId":"p","name":"二","createdAt":"2026-12-02T00:00:00Z"}]"#)
    private static func decode<T: Decodable>(_ json: String) -> T { try! JSONDecoder().decode(T.self, from: Data(json.utf8)) }

    private func shape(_ section: TaskTree.Section) -> Shape {
        Shape(key: section.id, all: section.all.map(\.id), shown: section.shown(open: false).map(\.id), members: section.members.map(\.id))
    }

    @Test func 收在谁下面和电脑侧栏一样() throws {
        let samples = try SharedRules.load().lineages
        #expect(samples.count > 80 && samples.flatMap(\.rows).contains { $0.count == 0 })
        #expect(Set(samples.flatMap(\.rows).compactMap(\.below?.tone)) == ["busy", "ask", "bad", "open"])
        for (at, sample) in samples.enumerated() {
            let tree = TaskTree(sample.tasks, project: "p", now: try #require(Instant.parse(sample.now)))
            #expect(tree.byRecency.map(shape) == sample.recent, "第 \(at) 份")
            #expect(tree.byBatch(Self.batches).map(shape) == sample.batches, "第 \(at) 份")
            let rows = sample.tasks.map { task in
                let tally = tree.lineage.tally(of: task)
                return Row(id: task.id, count: tally?.count, below: tally?.signal.map { Below(tone: $0.tone.rawValue, tip: $0.tip) },
                           children: tree.lineage.dispatched(by: task.id).map(\.id), parent: tree.lineage.parent(of: task)?.id)
            }
            #expect(rows == sample.rows, "第 \(at) 份")
        }
    }

    @Test func 没归档的一条都不丢() throws {
        for sample in try SharedRules.load().lineages {
            let tree = TaskTree(sample.tasks, project: "p", now: try #require(Instant.parse(sample.now)))
            let rows = sample.tasks.filter { $0.projectId == "p" && $0.parentId == nil }
            let here = rows.filter { !$0.archived && (!$0.isHandedOut || $0.handoff?.pending == true) }.map(\.id)
            // 从列表里那几行出发，一层层点「子任务」都走得到。
            var reached = Set(tree.byRecency.flatMap(\.all).map(\.id)), next = Array(reached)
            while let id = next.popLast() { next += tree.lineage.dispatched(by: id).map(\.id).filter { reached.insert($0).inserted } }
            #expect(reached.isSuperset(of: here))
            #expect(Set(tree.archived.map(\.id)) == Set(rows.filter(\.archived).map(\.id)))
        }
    }

    @Test func 旁白和来路() throws {
        let tasks: [TaskItem] = Self.decode(#"""
        [{"id":"bot","projectId":"p","title":"Bot","botId":"b","status":"done"},
         {"id":"a","projectId":"p","title":"父","status":"done","stage":"accepted","dispatchedBy":"bot"},
         {"id":"b","projectId":"p","title":"问","status":"paused","question":"？","dispatchedBy":"a"},
         {"id":"c","projectId":"p","title":"完","status":"done","stage":"accepted","dispatchedBy":"a"},
         {"id":"d","projectId":"p","title":"叶","status":"canceled","dispatchedBy":"c"},
         {"id":"e","projectId":"p","title":"老","status":"done","dispatchedBy":""}]
        """#)
        let tree = TaskTree(tasks, project: "p"), at = Dictionary(uniqueKeysWithValues: tasks.map { ($0.id, $0) })
        #expect(tree.byRecency.flatMap(\.all).map(\.id).sorted() == ["a", "e"], "Bot 派的单独成行")
        #expect(tree.lineage.parent(of: at["a"]!) == nil && tree.lineage.parent(of: at["b"]!)?.id == "a")
        #expect(tree.lineage.tally(of: at["a"]!)?.spoken == "2 条子任务，子任务「问」等你答复")
        #expect(tree.lineage.tally(of: at["c"]!) == Lineage.Tally(count: 1, signal: nil) && tree.lineage.tally(of: at["c"]!)?.spoken == "1 条子任务")
        #expect(tree.lineage.tally(of: at["e"]!) == nil)
    }
}
