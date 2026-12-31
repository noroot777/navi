import Foundation

extension TaskItem {
    /// 电脑上「需要你处理」那一档：等答复、失败、等裁定、待验收。先后就是判据：先看轮没轮到人，再看机器动没动
    /// （web/src/lib/taskAttention.ts 的 spreadBucket）。
    func isYourTurn(workers: [TaskItem]) -> Bool {
        if question != nil || hasFailed || awaitsRuling || awaitsAcceptance(workers: workers) { return true }
        return isTeamLead && !isMoving(workers: workers) && workers.contains { $0.question != nil }
    }

    /// 机器在动；派完活待命的团队看它的执行者。
    func isMoving(workers: [TaskItem]) -> Bool { isLive || (isTeamLead && workers.contains(where: \.isLive)) }
}

/// 项目列表：谁摆在外面、谁收进「好些天没动」那一组，各有什么事。先后照电脑给的，那是用户自己排的。
struct ProjectBoard: Sendable {
    /// 一个项目里此刻的事；没事的项目没有这一份。
    struct Signal: Equatable, Sendable {
        /// 在动的那几条：真在跑，还是都只在排队。
        var moving: StatusMark?
        /// 轮到你的几条，和里面最急的是哪一种。
        var waiting = 0
        var tone = Lineage.Signal.Tone.open

        static func + (a: Signal, b: Signal) -> Signal {
            Signal(moving: a.moving == .active || b.moving == .active ? .active : a.moving ?? b.moving, waiting: a.waiting + b.waiting,
                   tone: [a, b].filter { $0.waiting > 0 }.map(\.tone).min { rank($0) < rank($1) } ?? .open)
        }

        private static func rank(_ tone: Lineage.Signal.Tone) -> Int { tone == .ask ? 0 : tone == .bad ? 1 : 2 }

        var spoken: String {
            [moving.map { $0 == .active ? "有任务在跑" : "有任务在排队" }, waiting > 0 ? "\(waiting) 条等你处理" : nil].compactMap { $0 }.joined(separator: "，")
        }
    }

    /// 同电脑窄栏的文件夹（web/src/workspace/railModel.ts 的 QUIET_AFTER_DAYS）。
    static let quietAfterDays = 14

    let loose: [Project]
    let quiet: [Project]
    private let signals: [String: Signal]

    /// `keeping` 是正看着的那个：再久没动也摆在外面，在它自己的位置上。
    init(_ projects: [Project], _ tasks: [TaskItem], keeping: String?, now: Date = .now) {
        let still = Self.quiet(projects, tasks, now: now).subtracting([keeping].compactMap { $0 })
        loose = projects.filter { !still.contains($0.id) }
        quiet = projects.filter { still.contains($0.id) }

        let workers = Dictionary(grouping: tasks.filter { $0.parentId != nil }, by: { $0.parentId! })
        var signals: [String: Signal] = [:]
        // 只数列表里看得见的那些行：归档的、接力出去的、团队的执行者都不单独算。
        for task in tasks where task.parentId == nil && task.botId == nil && !task.archived && (!task.isHandedOut || task.handoff?.pending == true) {
            guard let found = Self.signal(task, workers[task.id] ?? []) else { continue }
            signals[task.projectId] = signals[task.projectId].map { $0 + found } ?? found
        }
        self.signals = signals
    }

    func signal(_ project: Project) -> Signal? { signals[project.id] }
    /// 收起来的那一组合起来说。
    var quietSignal: Signal? { quiet.compactMap(signal).reduce(nil) { $0.map { [next = $1] in $0 + next } ?? $1 } }

    private static func signal(_ task: TaskItem, _ workers: [TaskItem]) -> Signal? {
        if task.isYourTurn(workers: workers) {
            let tone: Lineage.Signal.Tone = switch task.mark(workers: workers) {
            case .attention: .ask
            case .error, .stalled: .bad
            default: .open
            }
            return Signal(waiting: 1, tone: tone)
        }
        guard task.isMoving(workers: workers) else { return nil }
        let team = [task] + (task.isTeamLead ? workers : [])
        return Signal(moving: team.contains { $0.isLive && $0.status != .queued } ? .active : .queued)
    }

    /// 「动静」是项目里任何一条任务（含执行者、归档了的）最后一次更新，没有任务的看项目建了多久。
    static func quiet(_ projects: [Project], _ tasks: [TaskItem], now: Date) -> Set<String> {
        var latest = Dictionary(projects.map { ($0.id, $0.createdAt) }) { $1 }
        for task in tasks { if let seen = latest[task.projectId], task.updatedAt > seen { latest[task.projectId] = task.updatedAt } }
        let cutoff = now.addingTimeInterval(-Double(quietAfterDays) * 86400)
        return Set(latest.filter { $0.value < cutoff }.keys)
    }
}
