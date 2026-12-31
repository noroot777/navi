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

    /// 一次点开以后要办的几件事。
    private enum Want { case load, earlier, more, check }
    /// 一次点开的活儿：同时只有一趟在问，忙着的时候来的先记下，做完手上的接着做。
    private struct Run {
        var wants: Set<Want> = []
        /// 手上这一截是哪一刻以后问来的（`learned` 的 tick）。
        var seen = 0
        var job: Task<Void, Never>?
    }

    private(set) var opened: [ProcessKey: Opened] = [:]
    /// 会话里那一行此刻的版本，和哪一刻知道的。
    @ObservationIgnored private var learned: [ProcessKey: (rev: String, tick: Int)] = [:]
    @ObservationIgnored private var tick = 0
    @ObservationIgnored private var runs: [Int: Run] = [:]
    @ObservationIgnored private var visits = 0
    @ObservationIgnored private let fetch: Fetch

    /// 电脑一次给这么多步（server/src/task-process/answer.ts）。
    static let page = 100

    init(fetch: @escaping Fetch) { self.fetch = fetch }

    func toggle(_ key: ProcessKey, latest: Bool) {
        if opened[key] != nil { close(key); return }
        opened[key] = Opened(visit: visit(), latest: latest)
        ask(key, .load)
    }

    private func visit() -> Int {
        visits += 1
        return visits
    }

    @discardableResult private func close(_ key: ProcessKey) -> Opened? {
        let was = opened.removeValue(forKey: key)
        if let was { runs[was.visit] = nil }
        return was
    }

    /// 没取成的再取一次：上回要办的还记着。
    func retry(_ key: ProcessKey) async {
        opened[key]?.problem = nil
        await ask(key, .check)?.value
    }

    /// 往后再取一页。
    func more(_ key: ProcessKey) async {
        guard let now = opened[key], now.loaded, now.end < now.total else { return }
        await ask(key, .more)?.value
    }

    /// 往前再取一页。
    func earlier(_ key: ProcessKey) async {
        guard let now = opened[key], now.start > 0 else { return }
        await ask(key, .earlier)?.value
    }

    /// 记下要办的，没人在办就开工。活儿不跟着来问的那一方取消：离开页面、那一行滑出屏幕，办到一半的照样办完。
    @discardableResult private func ask(_ key: ProcessKey, _ want: Want) -> Task<Void, Never>? {
        guard let visit = opened[key]?.visit else { return nil }
        var run = runs[visit] ?? Run()
        run.wants.insert(want)
        let job = run.job ?? Task { await work(key, visit) }
        run.job = job
        runs[visit] = run
        return job
    }

    /// 一件一件办，办到没有了为止。等的时候收起了、又点开了，回来的都不要。
    private func work(_ key: ProcessKey, _ visit: Int) async {
        var misses = 0
        while let now = opened[key], now.visit == visit, let want = next(key, now), misses < 3 {
            // 往前翻的那一页不核对后面的，不算问过。
            if want != .earlier { runs[visit]?.seen = learned[key]?.tick ?? 0 }
            do {
                let got = try await take(want, key, now)
                guard opened[key]?.visit == visit else { return }
                // 问的这一会儿里它一直在变，没接上：再来，几次都不成就等下一次轮询。
                guard let got else { misses += 1; runs[visit]?.wants.insert(want); continue }
                if got != opened[key] { opened[key] = got }
                runs[visit]?.wants.remove(want)
            } catch {
                guard opened[key]?.visit == visit else { return }
                opened[key]?.problem = error.said
                runs[visit]?.job = nil
                return
            }
        }
        if opened[key]?.visit == visit { runs[visit]?.wants = []; runs[visit]?.job = nil }
    }

    private func next(_ key: ProcessKey, _ now: Opened) -> Want? {
        guard let run = runs[now.visit] else { return nil }
        if !now.loaded || run.wants.contains(.load) { return .load }
        if run.wants.contains(.earlier), now.start > 0 { return .earlier }
        if run.wants.contains(.more), now.end < now.total { return .more }
        // 上一次问出去以后它又变了，别等下一次轮询（收了口就很久才有下一次）。
        if let learned = learned[key], learned.rev != now.rev, learned.tick > run.seen || run.wants.contains(.check) { return .check }
        return nil
    }

    /// 接不上是 nil。
    private func take(_ want: Want, _ key: ProcessKey, _ now: Opened) async throws -> Opened? {
        switch want {
        // 头一页；从最近几步看起的是最后一页。
        case .load: return Opened(visit: now.visit, latest: now.latest).taking(try await fetch(key, now.latest ? nil : 0, Self.page))
        // 带上手上头一步，对得上才接。
        case .earlier:
            let from = max(0, now.start - Self.page + 1)
            return try await joining(key, now, from: from, count: now.start - from + 1)
        case .more: return try await joining(key, now, from: now.end - 1, count: Self.page)
        // 又多了几步、最后一步自己长了、前面的改过，手上那一截都跟上。没翻到底的只核对一下，不多要。
        case .check:
            let whole = now.end >= now.total
            return try await joining(key, now, from: whole ? max(now.start, now.end - 2) : now.end - 1, count: whole ? Self.page : 1)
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

    /// 会话往前走了，开着的跟上。收口时几行收成一行，开着的就换到收成的那一行上接着开着，手上那几步先摆着。
    func follow(_ outline: ProcessOutline) async {
        tick += 1
        let was = learned
        learned = Dictionary(outline.turns.flatMap { turn in turn.lines.compactMap { line in line.rev.map { rev in
            let key = ProcessKey(turn: turn.id, line: line.id)
            return (key, was[key].flatMap { $0.rev == rev ? $0 : nil } ?? (rev, tick))
        } } }, uniquingKeysWith: { $1 })
        guard !opened.isEmpty else { return }
        let turns = Dictionary(outline.turns.map { ($0.id, $0) }, uniquingKeysWith: { $1 })
        var jobs: [Task<Void, Never>] = []
        // 正忙着的只记下，不等它：等它的那一方自己会等。
        func start(_ key: ProcessKey, _ want: Want) {
            let busy = opened[key].flatMap { runs[$0.visit]?.job } != nil
            if let job = ask(key, want), !busy { jobs.append(job) }
        }
        for (key, now) in opened {
            guard let turn = turns[key.turn] else { close(key); continue }
            if turn.lines.contains(where: { $0.id == key.line }) {
                if now.loaded, let rev = learned[key]?.rev, rev != now.rev { start(key, .check) }
                continue
            }
            close(key)
            guard let line = turn.lines.first(where: \.folds) ?? turn.lines.last(where: { $0.plan == nil }) else { continue }
            let next = ProcessKey(turn: key.turn, line: line.id)
            guard opened[next] == nil else { continue }
            var moved = Opened(visit: visit(), latest: true)
            (moved.rows, moved.start, moved.total, moved.loaded) = (now.rows, now.start, now.total, now.loaded)
            opened[next] = moved
            start(next, .load)
        }
        for job in jobs { await job.value }
    }
}
