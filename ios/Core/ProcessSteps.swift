import Foundation
import Observation

/// 点开了哪几行过程，各自取到了哪几步。开合记在这儿，不记在画它的那一行上：那一行滑出屏幕就没了，轮询也会把它换掉。
@MainActor @Observable
final class ProcessSteps {
    /// 点开的一行。手上是第 `start` 步起连着的一截。
    struct Opened: Equatable {
        /// 从最近几步看起：还在跑的、刚跑完接着看的。
        var latest = false
        var rows: [ProcessRow] = []
        var start = 0
        var total = 0
        /// 取到过了。
        var loaded = false
        var problem: String?
        var end: Int { start + rows.count }
    }

    private(set) var opened: [ProcessKey: Opened] = [:]
    @ObservationIgnored private var busy: Set<ProcessKey> = []
    @ObservationIgnored private let fetch: @Sendable (ProcessKey, _ from: Int) async throws -> ProcessPage

    /// 电脑一次给这么多步（server/src/task-process/routes.ts）。
    static let page = 100

    init(fetch: @escaping @Sendable (ProcessKey, Int) async throws -> ProcessPage) { self.fetch = fetch }

    func toggle(_ key: ProcessKey, latest: Bool) {
        if opened.removeValue(forKey: key) != nil { return }
        opened[key] = Opened(latest: latest)
        Task { await load(key) }
    }

    /// 没取成的再取一次。
    func retry(_ key: ProcessKey) async {
        opened[key]?.problem = nil
        await load(key)
    }

    private func load(_ key: ProcessKey) async {
        await ask(key, from: 0) { $0.rows = $1.rows; $0.start = 0 }
        guard let now = opened[key], now.latest, now.problem == nil, now.total > now.end else { return }
        let from = max(0, now.total - Self.page)
        await ask(key, from: from) { $0.rows = $1.rows; $0.start = from }
    }

    /// 往后再取一页。
    func more(_ key: ProcessKey) async {
        guard let now = opened[key], now.loaded, now.end < now.total else { return }
        await ask(key, from: now.end) { $0.rows += $1.rows }
    }

    /// 往前再取一页。
    func earlier(_ key: ProcessKey) async {
        guard let now = opened[key], now.start > 0 else { return }
        let from = max(0, now.start - Self.page)
        await ask(key, from: from) { $0.rows = $1.rows.prefix($0.start - from) + $0.rows; $0.start = from }
    }

    /// 同一行一次只问一件事：几趟叠着回来，接不成连着的一截。
    private func ask(_ key: ProcessKey, from: Int, _ take: (inout Opened, ProcessPage) -> Void) async {
        guard busy.insert(key).inserted else { return }
        defer { busy.remove(key) }
        do {
            let page = try await fetch(key, from)
            // 等的时候又收起了，就不要了。
            guard var now = opened[key] else { return }
            take(&now, page)
            now.total = page.total
            now.loaded = true
            now.problem = nil
            if opened[key] != now { opened[key] = now }
        } catch { if !Task.isCancelled { opened[key]?.problem = error.said } }
    }

    /// 会话往前走了，开着的跟上。收口时几行收成一行，开着的就换到收成的那一行上接着开着，手上那几步先摆着。
    func follow(_ outline: ProcessOutline) async {
        guard !opened.isEmpty else { return }
        let turns = Dictionary(outline.turns.map { ($0.id, $0) }, uniquingKeysWith: { $1 })
        for (key, was) in opened {
            guard let turn = turns[key.turn] else { opened[key] = nil; continue }
            if turn.lines.contains(where: { $0.id == key.line }) {
                // 还在跑的那一行会接着长，最后一步自己也会变（思考越写越长，几次重试并成一条）。
                if key.line == "now", was.loaded, was.end == was.total {
                    let from = max(was.start, was.end - 1)
                    await ask(key, from: from) { $0.rows = $0.rows.prefix(from - $0.start) + $1.rows }
                }
                continue
            }
            opened[key] = nil
            guard let line = turn.lines.first(where: \.folds) ?? turn.lines.last(where: { $0.plan == nil }) else { continue }
            let next = ProcessKey(turn: key.turn, line: line.id)
            guard opened[next] == nil else { continue }
            opened[next] = was
            opened[next]?.latest = true
            await load(next)
        }
    }
}
