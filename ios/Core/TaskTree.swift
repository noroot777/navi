import Foundation

/// 任务列表怎么分节、怎么排、旧的收起哪些。规则同电脑上的侧栏（web/src/workspace/taskTreeModel.ts）：只认更新时间倒序，
/// 不按状态提升任何一档，唯一的例外是用户手动置顶的。
struct TaskTree: Sendable {
    struct Section: Identifiable, Equatable, Sendable {
        enum Kind: Equatable, Sendable { case pinned, rest, batch(Batch), loose }
        var id: String
        var kind: Kind
        var all: [TaskItem]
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

    private let workers: [String: [TaskItem]]
    private let mine: [TaskItem]
    private let now: Date

    init(_ tasks: [TaskItem], project: String?, now: Date = .now) {
        workers = Dictionary(grouping: tasks.filter { $0.parentId != nil }, by: { $0.parentId! })
            .mapValues { $0.sorted { $0.createdAt < $1.createdAt } }
        mine = tasks.filter { $0.projectId == project && $0.parentId == nil && $0.botId == nil }
        self.now = now
    }

    func workers(of task: TaskItem) -> [TaskItem] { task.isTeamLead ? workers[task.id] ?? [] : [] }

    /// 接力出去的在这台上是历史存档，不留行（还没确认送达的除外）。
    private var active: [TaskItem] { mine.filter { !$0.archived && (!$0.isHandedOut || $0.handoff?.pending == true) } }

    var archived: [TaskItem] { mine.filter(\.archived).sorted { ($0.archivedAt ?? .distantPast) > ($1.archivedAt ?? .distantPast) } }

    private static func byUpdated(_ tasks: [TaskItem]) -> [TaskItem] { tasks.sorted { $0.updatedAt > $1.updatedAt } }
    private static func byPin(_ tasks: [TaskItem]) -> [TaskItem] {
        tasks.sorted { ($0.pinnedAt ?? 0, $0.updatedAt) > ($1.pinnedAt ?? 0, $1.updatedAt) }
    }

    /// 置顶的一节、其余的一节；空的不出现。
    var byRecency: [Section] {
        [section("pinned", .pinned, Self.byPin(active.filter { $0.pinnedAt != nil })),
         section("rest", .rest, Self.byUpdated(active.filter { $0.pinnedAt == nil }))].filter { !$0.all.isEmpty }
    }

    /// 每个分组一节（空的也在，好整组运行），最后是没分组的。
    func byBatch(_ batches: [Batch]) -> [Section] {
        func sorted(_ tasks: [TaskItem]) -> [TaskItem] {
            Self.byPin(tasks.filter { $0.pinnedAt != nil }) + Self.byUpdated(tasks.filter { $0.pinnedAt == nil })
        }
        let tasks = active
        let loose = tasks.filter { $0.groupId == nil }
        return batches.sorted { $0.createdAt < $1.createdAt }
            .map { batch in section(batch.id, .batch(batch), sorted(tasks.filter { $0.groupId == batch.id })) }
            + (loose.isEmpty ? [] : [section("loose", .loose, sorted(loose))])
    }

    private func section(_ id: String, _ kind: Section.Kind, _ tasks: [TaskItem]) -> Section {
        let cutoff = now.addingTimeInterval(-Self.keepsFresh)
        var hidden = Set(tasks.filter { $0.updatedAt < cutoff && !keepsVisible($0) }.map(\.id))
        // 全都旧时至少露出最新那一条，否则整节只剩一个「另外 N 条」。
        if hidden.count == tasks.count, let latest = tasks.max(by: { $0.updatedAt < $1.updatedAt }) { hidden.remove(latest.id) }
        return Section(id: id, kind: kind, all: tasks, hidden: hidden)
    }

    /// 标出来的和留下来的必须是同一批：等你验收、失败、等你指挥的，多旧都不藏。
    private func keepsVisible(_ task: TaskItem) -> Bool {
        let team = workers(of: task)
        return task.pinnedAt != nil || task.status == .failed || task.needsYourCommand(workers: team) || task.awaitsAcceptance(workers: team)
    }
}
