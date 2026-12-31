import Foundation

/// 任务列表怎么分节、怎么排、旧的收起哪些。规则同电脑上的侧栏（web/src/workspace/taskTreeModel.ts、dispatchForest.ts）：
/// 只认更新时间倒序，不按状态提升任何一档，唯一的例外是用户手动置顶的。派出去的收在派它的那条下面，不单独成行。
struct TaskTree: Sendable {
    struct Section: Identifiable, Equatable, Sendable {
        enum Kind: Equatable, Sendable { case pinned, rest, batch(Batch), loose }
        var id: String
        var kind: Kind
        /// 单独成行的。
        var all: [TaskItem]
        /// 归这一节的全部，连同收进别人下面的。
        var members: [TaskItem]
        /// 超过一天没动、先收着的那几条。
        var hidden: Set<String>

        func shown(open: Bool) -> [TaskItem] { open ? all : all.filter { !hidden.contains($0.id) } }
        var title: String {
            switch kind {
            case .pinned: "置顶"
            case .rest: "任务"
            case .batch(let batch): batch.label
            case .loose: "未分组"
            }
        }
    }

    static let keepsFresh: TimeInterval = 24 * 60 * 60

    let lineage: Lineage
    private let mine: [TaskItem]
    private let now: Date

    init(_ tasks: [TaskItem], project: String?, now: Date = .now) {
        lineage = Lineage(tasks)
        mine = tasks.filter { $0.projectId == project && $0.parentId == nil && $0.botId == nil }
        self.now = now
    }

    /// 接力出去的在这台上是历史存档，不留行（还没确认送达的除外）。置顶的在前，其余按更新时间。
    private var active: [TaskItem] {
        let rows = mine.filter { !$0.archived && (!$0.isHandedOut || $0.handoff?.pending == true) }
        return rows.filter { $0.pinnedAt != nil }.sorted { ($0.pinnedAt ?? 0, $0.updatedAt) > ($1.pinnedAt ?? 0, $1.updatedAt) }
            + rows.filter { $0.pinnedAt == nil }.sorted { $0.updatedAt > $1.updatedAt }
    }

    /// 归档区一条一行，不收：派活的那条归档了，它名下归档的几条不能跟着没了去处。
    var archived: [TaskItem] { mine.filter(\.archived).sorted { ($0.archivedAt ?? .distantPast) > ($1.archivedAt ?? .distantPast) } }

    /// 置顶的一节、其余的一节；空的不出现。
    var byRecency: [Section] {
        let rows = active, forest = DispatchForest(rows, lineage)
        return [section("pinned", .pinned, rows.filter { $0.pinnedAt != nil }, forest),
                section("rest", .rest, rows.filter { $0.pinnedAt == nil }, forest)].filter { !$0.all.isEmpty }
    }

    /// 每个分组一节（空的也在，好整组运行），最后是没分组的。各节只在自己里面收：派它的那条在别的分组，就在自己的分组里单独成行。
    func byBatch(_ batches: [Batch]) -> [Section] {
        let rows = active
        func own(_ id: String, _ kind: Section.Kind, _ rows: [TaskItem]) -> Section { section(id, kind, rows, DispatchForest(rows, lineage)) }
        let loose = rows.filter { $0.groupId == nil }
        return batches.sorted { $0.createdAt < $1.createdAt }
            .map { batch in own(batch.id, .batch(batch), rows.filter { $0.groupId == batch.id }) }
            + (loose.isEmpty ? [] : [own("loose", .loose, loose)])
    }

    private func section(_ id: String, _ kind: Section.Kind, _ members: [TaskItem], _ forest: DispatchForest) -> Section {
        let cutoff = now.addingTimeInterval(-Self.keepsFresh)
        let roots = members.filter { forest.host[$0.id] == nil }.map { task in
            let family = forest.family(task)
            return (task: task, latest: family.map(\.updatedAt).max()!, stale: family.allSatisfy { $0.updatedAt < cutoff && !keepsVisible($0) })
        }
        // 不是置顶的按整棵最近的动静排。
        let tasks = (roots.filter { $0.task.pinnedAt != nil } + roots.filter { $0.task.pinnedAt == nil }.sorted { $0.latest > $1.latest }).map(\.task)
        var hidden = Set(roots.filter(\.stale).map(\.task.id))
        // 全都旧时至少露出最新那一条，否则整节只剩一个「另外 N 条」。
        if hidden.count == tasks.count, let latest = tasks.max(by: { $0.updatedAt < $1.updatedAt }) { hidden.remove(latest.id) }
        return Section(id: id, kind: kind, all: tasks, members: members, hidden: hidden)
    }

    /// 标出来的和留下来的必须是同一批：等你验收、失败、等你指挥的，还有名下有事的，多旧都不藏。
    private func keepsVisible(_ task: TaskItem) -> Bool {
        let team = lineage.workers(of: task)
        return task.pinnedAt != nil || task.status == .failed || task.needsYourCommand(workers: team) || task.awaitsAcceptance(workers: team)
            || lineage.tally(of: task)?.signal != nil
    }
}
