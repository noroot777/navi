import Foundation

/// 谁在谁名下：团队的执行者（`parentId`），和派出去的任务（`dispatchedBy`）。后者是完整独立的任务，只是收在派它的那条
/// 下面。规则同 web/src/lib/dispatchTree.ts、dispatchFamily.ts、taskLook.ts，scripts/test-core.mjs 拿同一批任务对两边的答案。
struct Lineage: Sendable {
    /// 名下最该被看见的那一条：它是哪一档，念出来是哪条、怎么了。
    struct Signal: Equatable, Sendable {
        enum Tone: String, Sendable { case busy, ask, bad, open }
        var tone: Tone
        var tip: String
    }

    struct Tally: Equatable, Sendable {
        /// 直接派出去、没归档的几条。中间那条归档了、更底下还有的，是 0 也算有。
        var count: Int
        var signal: Signal?
        var spoken: String { ["\(count) 条子任务", signal?.tip].compactMap { $0 }.joined(separator: "，") }
    }

    private let byId: [String: TaskItem]
    private let workers: [String: [TaskItem]]
    /// 派活的那条 → 它直接派出去的，含归档的：归档是「这条不用再看了」，不是它名下那几条跟上面断了。
    private let edges: [String: [TaskItem]]

    init(_ tasks: [TaskItem]) {
        byId = Dictionary(tasks.map { ($0.id, $0) }) { $1 }
        workers = Dictionary(grouping: tasks.filter { $0.parentId != nil }, by: { $0.parentId! })
            .mapValues { $0.sorted { $0.createdAt < $1.createdAt } }
        edges = Dictionary(grouping: tasks.filter { $0.parentId == nil && $0.dispatchedBy != nil && $0.dispatchedBy != $0.id }, by: { $0.dispatchedBy! })
    }

    func workers(of task: TaskItem) -> [TaskItem] { task.isTeamLead ? workers[task.id] ?? [] : [] }

    /// 派 `id` 的那条是谁派的。
    fileprivate func dispatcher(of id: String) -> String? {
        byId[id].flatMap { $0.parentId == nil ? $0.dispatchedBy : nil }
    }

    /// 派它的那条任务，还在才有。Bot 的对话手机上不列，不算。
    func parent(of task: TaskItem) -> TaskItem? {
        guard task.parentId == nil, let by = task.dispatchedBy, by != task.id, let parent = byId[by], parent.botId == nil else { return nil }
        return parent
    }

    /// 名下整棵往下、没归档的。
    func below(_ id: String) -> [TaskItem] { Self.subtree(edges, id).filter { !$0.archived } }

    /// 「子任务」里列的那几条，按派出的先后；中间那条归档了，它底下的顶上来。
    func dispatched(by id: String) -> [TaskItem] {
        var seen: Set = [id]
        func walk(_ id: String) -> [TaskItem] {
            (edges[id] ?? []).sorted { $0.createdAt < $1.createdAt }.flatMap { child in
                seen.insert(child.id).inserted ? (child.archived ? walk(child.id) : [child]) : []
            }
        }
        return walk(id)
    }

    /// 名下什么都没有就是 nil。
    func tally(of task: TaskItem) -> Tally? {
        let below = below(task.id)
        return below.isEmpty ? nil : Tally(count: edges[task.id]?.count { !$0.archived } ?? 0, signal: signal(below))
    }

    /// 往上带的那几档，排前面的压过后面的。
    private static let rollUp: [StatusMark] = [.attention, .error, .stalled, .active, .working, .queued, .waiting, .unaccepted]

    private func signal(_ below: [TaskItem]) -> Signal? {
        let ranked = below.compactMap { task in
            task.mark(workers: workers(of: task)).flatMap(Self.rollUp.firstIndex).map { (rank: $0, task: task) }
        }
        guard let (rank, task) = ranked.min(by: { $0.rank < $1.rank }) else { return nil }
        let tone: Signal.Tone = switch Self.rollUp[rank] {
        case .attention: .ask
        case .error, .stalled: .bad
        case .unaccepted: .open
        default: .busy
        }
        return Signal(tone: tone, tip: "子任务「\(task.displayTitle)」\(task.statusLine(workers: workers(of: task)).words[0].text)")
    }

    /// 整棵往下，不含自己。脏数据成环时每条只走一次。
    fileprivate static func subtree(_ children: [String: [TaskItem]], _ id: String) -> [TaskItem] {
        var seen: Set = [id], found: [TaskItem] = [], level = children[id] ?? []
        while !level.isEmpty {
            level = level.filter { seen.insert($0.id).inserted }
            found += level
            level = level.flatMap { children[$0.id] ?? [] }
        }
        return found
    }
}

/// 一份列表里，派出去的收进谁那一行（web/src/workspace/dispatchForest.ts）。收在谁下面只看这份列表里有的：派它的那条不在
/// （归档了、在别的项目或分组），就往上找，找不到就自己单独成行。
struct DispatchForest: Sendable {
    /// 收进别人下面、不单独成行的 → 收在谁下面。
    let host: [String: String]
    private let children: [String: [TaskItem]]

    init(_ rows: [TaskItem], _ lineage: Lineage) {
        let ids = Set(rows.map(\.id))
        var host: [String: String] = [:]
        for row in rows {
            var by = lineage.dispatcher(of: row.id), seen: Set = [row.id]
            while let next = by, seen.insert(next).inserted {
                if ids.contains(next) { host[row.id] = next; break }
                by = lineage.dispatcher(of: next)
            }
        }
        // 脏数据成环（互相记成派活的）时，环上哪条都够不着顶层，收进去就一起看不见了：挑一条拆回顶层。
        let below = Dictionary(grouping: rows.filter { host[$0.id] != nil }, by: { host[$0.id]! })
        var reached: Set<String> = []
        func visit(_ id: String) { reached.formUnion([id] + Lineage.subtree(below, id).map(\.id)) }
        for row in rows where host[row.id] == nil { visit(row.id) }
        for row in rows where !reached.contains(row.id) {
            host[row.id] = nil
            visit(row.id)
        }
        self.host = host
        children = Dictionary(grouping: rows.filter { host[$0.id] != nil }, by: { host[$0.id]! })
    }

    /// 这一行连同收进它下面的。
    func family(_ task: TaskItem) -> [TaskItem] { [task] + Lineage.subtree(children, task.id) }
}
