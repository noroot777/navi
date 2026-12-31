import Foundation
import Observation

/// 点开了哪几行过程，各自取到了哪几步。开合记在这儿，不记在画它的那一行上：那一行滑出屏幕就没了，轮询也会把它换掉。
@MainActor @Observable
final class ProcessSteps {
    /// 点开的一行。手上是第 `start` 步起连着的一截。
    struct Opened: Equatable {
        /// 哪一次点开的。收起再点开是另一次：上一次还在路上的那几页，回来了也不归它。
        let visit: Int
        /// 从最近几步看起：还在跑的、刚跑完接着看的。
        var latest = false
        var rows: [ProcessRow] = []
        var start = 0
        var total = 0
        /// 手上这一截核对到了那一行的哪个版本。
        var rev = ""
        /// 取到过了。
        var loaded = false
        var problem: String?
        var end: Int { start + rows.count }

        /// 新来的一页接到手上这一截上。两份要有一步是同一步（同号就是到它为止都一样），接不上是 nil。
        func taking(_ page: ProcessPage) -> Opened? {
            var now = self
            let last = page.from + page.rows.count
            now.total = page.total
            now.loaded = true
            now.problem = nil
            // 手上的整个在它里面，用它的就是。
            if rows.isEmpty || (page.from == start && last >= end) { now.rows = page.rows; now.start = page.from; now.rev = page.rev; return now }
            let same = max(start, page.from)
            guard same < min(end, last), rows[same - start].id == page.rows[same - page.from].id else { return nil }
            if last >= end {
                now.rows = Array(rows[..<(same - start)]) + page.rows[(same - page.from)...]
                now.rev = page.rev
            } else {
                // 接在前头的：后面那些这一页没核对，版本照旧。
                let seam = last - 1
                guard rows[seam - start].id == page.rows[seam - page.from].id else { return nil }
                now.rows = Array(page.rows[..<(same - page.from)]) + rows
            }
            now.start = min(start, page.from)
            return now
        }
    }

    typealias Fetch = @Sendable (ProcessKey, _ from: Int?, _ count: Int) async throws -> ProcessPage

    private(set) var opened: [ProcessKey: Opened] = [:]
    /// 会话里那一行此刻的版本。
    @ObservationIgnored private var revs: [ProcessKey: String] = [:]
    /// 哪几次点开的正在问。
    @ObservationIgnored private var busy: Set<Int> = []
    @ObservationIgnored private var visits = 0
    @ObservationIgnored private let fetch: Fetch

    /// 电脑一次给这么多步（server/src/task-process/answer.ts）。
    static let page = 100

    init(fetch: @escaping Fetch) { self.fetch = fetch }

    func toggle(_ key: ProcessKey, latest: Bool) {
        if opened.removeValue(forKey: key) != nil { return }
        opened[key] = Opened(visit: visit(), latest: latest)
        Task { await load(key) }
    }

    private func visit() -> Int {
        visits += 1
        return visits
    }

    /// 没取成的再取一次。
    func retry(_ key: ProcessKey) async {
        guard let now = opened[key] else { return }
        opened[key]?.problem = nil
        if !now.loaded { await load(key) } else if now.end < now.total { await more(key) } else { await catchUp(key) }
    }

    /// 头一页；从最近几步看起的是最后一页。
    private func load(_ key: ProcessKey) async {
        await ask(key) { [fetch] now in
            let page = try await fetch(key, now.latest ? nil : 0, Self.page)
            return Opened(visit: now.visit, latest: now.latest).taking(page)
        }
        await settle(key)
    }

    /// 往后再取一页，从手上最后一步起要：对得上才接。
    func more(_ key: ProcessKey) async {
        guard let now = opened[key], now.loaded, now.end < now.total else { return }
        await ask(key) { try await self.joining(key, $0, from: $0.end - 1, count: Self.page) }
        await settle(key)
    }

    /// 往前再取一页，带上手上头一步。
    func earlier(_ key: ProcessKey) async {
        guard let now = opened[key], now.start > 0 else { return }
        await ask(key) {
            let from = max(0, $0.start - Self.page + 1)
            return try await self.joining(key, $0, from: from, count: $0.start - from + 1)
        }
        await settle(key)
    }

    /// 那一行里面变了（又多了几步、最后一步自己长了、前面的改过），手上那一截跟上。没翻到底的只核对一下，不多要。
    private func catchUp(_ key: ProcessKey) async {
        await ask(key) {
            let whole = $0.end >= $0.total
            return try await self.joining(key, $0, from: whole ? max($0.start, $0.end - 2) : $0.end - 1, count: whole ? Self.page : 1)
        }
    }

    /// 取一页接上；接不上就把手上这一截照新的重取一份，还是从同一步看起。
    private func joining(_ key: ProcessKey, _ held: Opened, from: Int, count: Int) async throws -> Opened? {
        if let next = held.taking(try await fetch(key, max(0, from), count)) { return next }
        var fresh = Opened(visit: held.visit, latest: held.latest)
        var page = try await fetch(key, held.start, Self.page)
        // 短了，连开头那一步都没了。
        if page.rows.isEmpty { page = try await fetch(key, nil, Self.page) }
        while let next = fresh.taking(page) {
            fresh = next
            if fresh.end >= min(held.end, fresh.total) { return fresh }
            page = try await fetch(key, fresh.end - 1, Self.page)
            // 一步都没往前就别再要了。
            if page.from + page.rows.count <= fresh.end { return nil }
        }
        return nil
    }

    /// 同一次点开的一回只问一件事；等的时候收起了、又点开了，回来的都不要。
    private func ask(_ key: ProcessKey, _ work: (Opened) async throws -> Opened?) async {
        guard let was = opened[key], busy.insert(was.visit).inserted else { return }
        defer { busy.remove(was.visit) }
        do {
            let next = try await work(was)
            guard let next, let now = opened[key], now.visit == was.visit, now != next else { return }
            opened[key] = next
        } catch {
            if !Task.isCancelled, opened[key]?.visit == was.visit { opened[key]?.problem = error.said }
        }
    }

    /// 问别的那一会儿里它又变了：补上，别等下一次轮询（收了口就很久才有下一次）。
    private func settle(_ key: ProcessKey) async {
        if let now = opened[key], now.problem == nil, stale(key, now) { await catchUp(key) }
    }
    private func stale(_ key: ProcessKey, _ now: Opened) -> Bool { now.loaded && revs[key].map { $0 != now.rev } ?? false }

    /// 会话往前走了，开着的跟上。收口时几行收成一行，开着的就换到收成的那一行上接着开着，手上那几步先摆着。
    func follow(_ outline: ProcessOutline) async {
        revs = Dictionary(outline.turns.flatMap { turn in turn.lines.compactMap { line in line.rev.map { (ProcessKey(turn: turn.id, line: line.id), $0) } } }, uniquingKeysWith: { $1 })
        guard !opened.isEmpty else { return }
        let turns = Dictionary(outline.turns.map { ($0.id, $0) }, uniquingKeysWith: { $1 })
        for key in Array(opened.keys) {
            guard let was = opened[key] else { continue }
            guard let turn = turns[key.turn] else { opened[key] = nil; continue }
            if turn.lines.contains(where: { $0.id == key.line }) {
                if stale(key, was) { await catchUp(key) }
                continue
            }
            opened[key] = nil
            guard let line = turn.lines.first(where: \.folds) ?? turn.lines.last(where: { $0.plan == nil }) else { continue }
            let next = ProcessKey(turn: key.turn, line: line.id)
            guard opened[next] == nil else { continue }
            var moved = Opened(visit: visit(), latest: true)
            (moved.rows, moved.start, moved.total, moved.loaded) = (was.rows, was.start, was.total, was.loaded)
            opened[next] = moved
            await load(next)
        }
    }
}
