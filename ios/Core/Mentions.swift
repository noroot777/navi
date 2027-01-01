import Foundation
import Observation

/// 话里提到的一条任务，此刻知道多少。
enum Mention {
    case task(TaskItem)
    /// 删了，或者看不到。
    case gone
    case asking
}

extension Desk {
    func mention(_ id: String) -> Mention {
        if let task = task(id) { return .task(task) }
        guard let stray = strays.found[id] else { return .asking }
        return stray.map(Mention.task) ?? .gone
    }
}

/// 话里提到、任务列表里却没有的那几条，一条条单独问来的。问来的只说明那一刻：后来哪儿说它没了，就是没了。
/// 还在的每回都重问；没了的等刷新、重新连上、再打开对话时重问，平时又看得见了会先出现在列表里。
@MainActor @Observable
final class Strays {
    /// nil = 不在了或看不到。
    private(set) var found: [String: TaskItem?] = [:]

    @ObservationIgnored private let api: API
    @ObservationIgnored private let clock: Clock
    /// 手上那一份是哪一刻的。
    @ObservationIgnored private var landed: [String: Int] = [:]
    /// 上回单独问是哪一刻。那以后又起了疑（`doubted`）的都得重问。
    @ObservationIgnored private var asked: [String: Int] = [:]
    @ObservationIgnored private var doubted = 0

    /// 几条一起问。
    private static let abreast = 4

    init(api: API, clock: Clock) {
        self.api = api
        self.clock = clock
    }

    /// 手上问来的都不作数了，再核一遍；核到之前先照旧。
    func doubt() { doubted = clock.tick() }

    /// `turn` 那一刻，列表或者任务页说这几条没了。
    func gone(_ ids: some Sequence<String>, read turn: Int) {
        for id in ids where land(id, nil, turn) { asked[id] = nil }
    }

    /// 把 `ids` 里列表没有的单独问来。没问到的下回再问。
    func seek(_ ids: Set<String>, besides tasks: [TaskItem]) async {
        var due = ids.subtracting(tasks.map(\.id)).filter { (found[$0] ?? nil) != nil || asked[$0, default: 0] <= doubted }[...]
        while !due.isEmpty {
            let some = due.prefix(Self.abreast)
            due = due.dropFirst(some.count)
            let answered = await withTaskGroup(of: Bool.self) { group in
                for id in some { group.addTask { await self.ask(id) } }
                var all = true
                for await one in group { all = all && one }
                return all
            }
            // 网断了：剩下的不一条条等到超时。
            if !answered { return }
        }
    }

    private func ask(_ id: String) async -> Bool {
        let turn = clock.tick()
        asked[id] = turn
        do {
            var task = try await api.task(id).item
            task.body = nil
            land(id, task, turn)
        } catch let error as APIError where error.status == 404 || error.status == 403 { land(id, nil, turn) } catch {
            if asked[id] == turn { asked[id] = nil }
            return false
        }
        return true
    }

    @discardableResult
    private func land(_ id: String, _ task: TaskItem?, _ turn: Int) -> Bool {
        guard turn > landed[id, default: 0] else { return false }
        landed[id] = turn
        if found[id] != .some(task) { found[id] = .some(task) }
        return true
    }
}
