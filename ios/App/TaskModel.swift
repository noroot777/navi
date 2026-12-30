import Foundation
import Observation

/// 一条任务页上的东西：正文、会话、待发送的、哨兵、审查。
@MainActor @Observable
final class TaskModel {
    let id: String
    let desk: Desk

    private(set) var body: String?
    private(set) var lines: [ConversationLine] = []
    /// 会话读成过一次没有。没读成之前，空的不等于「还没有输出」。
    private(set) var loaded = false
    private(set) var problem: String?
    private(set) var pending: [PendingMessage] = []
    /// 刚发的那句已经画在会话里，等它开跑的这一小会儿不再排一遍。
    var waiting: [PendingMessage] { pending.filter { UserText.display($0.text).trimmed != echo?.text } }
    private(set) var monitors: [Monitor] = []
    /// 还会到点再跑的那条定时。
    private(set) var schedule: Schedule?
    private(set) var rounds: [ReviewRound] = []
    /// 斜杠命令当场给的结果，不进会话。
    private(set) var commandResult: [Markdown.Block]?
    /// 刚发出去、会话里还没记下的那一句。
    private(set) var echo: Echo?
    private(set) var sending = false

    struct Echo: Equatable {
        var text: String
        /// 发的时候会话里有几句人说的；多出一句就是记下了。
        var after: Int
    }

    @ObservationIgnored private var sources: [Conversation.Source] = []
    @ObservationIgnored private var drawn: (sources: [Conversation.Source], end: Date?)?
    @ObservationIgnored private var userTurns = 0
    @ObservationIgnored private var issued = 0
    @ObservationIgnored private var applied = 0
    @ObservationIgnored private var asides = 0
    /// 上一趟没读成，慢拍里接着试。
    @ObservationIgnored private var stale = false

    /// 会话多久拉一次；待发送、哨兵、审查慢两拍。
    private static let every: Duration = .seconds(3)
    private static let slow = 3

    init(id: String, desk: Desk) {
        self.id = id
        self.desk = desk
    }

    private var api: API { desk.api }
    private var task: TaskItem? { desk.task(id) }

    /// 看着这一页的时候一直转。任务状态一变就从头来一轮：收尾那一段、刚被投递出去的排队消息，都在那一刻落定。
    func watch() async {
        async let text: Void = sync()
        async let talk: Void = pull(all: true)
        async let side: Void = loadSide(review: true)
        _ = await (text, talk, side)
        var beat = 0
        while !Task.isCancelled {
            do { try await Task.sleep(for: Self.every) } catch { return }
            beat += 1
            let live = task?.isLive == true || task?.verifyRound != nil
            let slowBeat = beat % Self.slow == 0
            if live || slowBeat { await sync() }
            if live || (slowBeat && stale) { await pull(all: false) }
            if slowBeat { await loadSide(review: live || rounds.contains { $0.verdict == .running }) }
        }
    }

    func refresh() async {
        async let list = desk.refresh()
        async let text: Void = sync()
        async let talk: Void = pull(all: true)
        async let side: Void = loadSide(review: true)
        _ = await (list, text, talk, side)
    }

    /// 这一条任务自己的状态和正文；列表那边拉得慢。
    private func sync() async {
        do {
            var full = try await api.task(id)
            if body != full.body { body = full.body }
            full.body = nil
            if desk.task(id) != full { desk.put(full) }
        } catch let error as APIError where error.status == 404 { desk.drop(task: id) }
        // 断没断、断在哪一头，由列表那一轮去认。
        catch { if !Task.isCancelled, desk.trouble == nil { await desk.refresh() } }
    }

    /// 收了尾又没变过的会话不重读。
    private func pull(all: Bool) async {
        issued += 1
        let turn = issued
        do {
            let sessions = try await api.sessions(id)
            let had = Dictionary(sources.map { ($0.session.id, $0) }, uniquingKeysWith: { $1 })
            let api = api
            let found = try await withThrowingTaskGroup(of: (Int, Conversation.Source).self) { group in
                for (index, session) in sessions.enumerated() {
                    if !all, session.endedAt != nil, let same = had[session.id], same.session == session {
                        group.addTask { (index, same) }
                        continue
                    }
                    group.addTask {
                        async let output = api.output(session.id)
                        async let notices = try? api.notices(session.id)
                        return (index, Conversation.Source(session: session, output: try await output, notices: await notices ?? had[session.id]?.notices ?? []))
                    }
                }
                var found: [(Int, Conversation.Source)] = []
                for try await one in group { found.append(one) }
                return found.sorted { $0.0 < $1.0 }.map(\.1)
            }
            guard turn > applied else { return }
            applied = turn
            sources = found
            await draw()
            loaded = true
            stale = false
            if problem != nil { problem = nil }
        } catch {
            guard turn > applied, !Task.isCancelled, !(error is CancellationError) else { return }
            applied = turn
            stale = true
            // 断线那一句顶上已经在说；这里只说「列表通、会话不通」。
            problem = desk.trouble == nil ? "会话没读到：\(error.said)" : nil
        }
    }

    private func draw() async {
        let now = sources, end = task?.endedAt
        if let drawn, drawn.sources == now, drawn.end == end { return }
        drawn = (now, end)
        let made = await Self.compose(now, end)
        guard let drawn, drawn.sources == now else { return }
        lines = made.lines
        let heard = made.userTurns > userTurns
        userTurns = made.userTurns
        // 排着的那条多半就是刚进会话的这一句，别等慢拍再收走。
        if heard, !pending.isEmpty { Task { await loadSide(review: false) } }
        if let echo, userTurns > echo.after { self.echo = nil }
    }

    @concurrent private static func compose(_ sources: [Conversation.Source], _ end: Date?) async -> (lines: [ConversationLine], userTurns: Int) {
        let rows = Conversation.rows(sources, taskEndedAt: end)
        return (ConversationLine.lines(rows), rows.count { if case .user = $0.content { true } else { false } })
    }

    private func loadSide(review: Bool) async {
        asides += 1
        let turn = asides
        async let pending = try? api.pending(id)
        async let monitors = try? api.monitors(id)
        // 没定过时的不去问。
        let timed = task?.scheduleId != nil
        async let schedule = timed ? try? api.schedule(id) : nil
        async let info = review ? try? api.review(id) : nil
        let (p, m, s, r) = await (pending, monitors, schedule, info)
        guard turn == asides else { return }
        if let p, self.pending != p { self.pending = p }
        if let m = m?.filter(\.running), self.monitors != m { self.monitors = m }
        if !timed { self.schedule = nil } else if let s { self.schedule = s.enabled ? s : nil }
        if let r, rounds != r.rounds { rounds = r.rounds }
    }

    // MARK: 说一句

    private var draftKey: String { "reply:\(id)" }
    var draft: String {
        get { desk.drafts[draftKey] }
        set { desk.drafts[draftKey] = newValue }
    }

    private func restore(_ text: String) {
        let typed = draft
        draft = typed.trimmed.isEmpty ? text : "\(text)\n\n\(typed)"
    }

    /// 发出去；`at` 是定时的那个时刻。没发成，字放回输入框。
    func send(at: Date? = nil) async -> Notice? {
        let text = draft.trimmed
        guard !text.isEmpty, !sending else { return nil }
        sending = true
        defer { sending = false }
        commandResult = nil
        draft = ""
        // 在跑的时候发的会先排着，没真发出去就不贴进会话。
        if at == nil, task?.isLive != true { echo = Echo(text: text, after: userTurns) }
        do {
            let result = try await api.reply(id, text, at: at)
            if result.command == true {
                echo = nil
                if result.recorded != true, let said = result.text, !said.isEmpty { commandResult = Markdown.parse(said) }
            } else if result.scheduled == true {
                echo = nil
                if let message = result.message, !pending.contains(where: { $0.id == message.id }) { pending.append(message) }
            }
            async let list = desk.refresh()
            async let talk: Void = pull(all: false)
            async let side: Void = loadSide(review: false)
            _ = await (list, talk, side)
            return nil
        } catch {
            echo = nil
            restore(text)
            return Notice(at == nil ? "没发出去" : "没定上", error)
        }
    }

    /// 答它问的那几件事。答上了先贴进会话，等它把话接走；前面还有人在跑就是排着，底下会列出来。
    func answer(_ answer: Answer) async -> Notice? {
        let after = userTurns
        do {
            let result = try await api.answer(id, answer)
            if result.queued != true { echo = Echo(text: answer.answer, after: after) }
            async let list = desk.refresh()
            async let talk: Void = pull(all: false)
            async let side: Void = loadSide(review: false)
            _ = await (list, talk, side)
            return nil
        } catch {
            // 多半是题已经换了：把新的那一问拿来。
            await desk.refresh()
            return Notice("答复没发出去", error)
        }
    }

    /// 从队列上取下来。`keep` = 把字放回输入框。
    func cancel(_ message: PendingMessage, keep: Bool) async -> Notice? {
        do {
            try await api.cancelPending(message.id)
            pending.removeAll { $0.id == message.id }
            if keep, !message.text.trimmed.isEmpty { restore(message.text.trimmed) }
            return nil
        } catch {
            await loadSide(review: false)
            return Notice(keep ? "没能撤回" : "没能取消", error)
        }
    }

    func unschedule() async -> Notice? {
        do {
            try await api.unschedule(id)
            schedule = nil
            await sync()
            return nil
        } catch { return Notice("没能取消定时", error) }
    }

    func stop(_ monitor: Monitor) async -> Notice? {
        do {
            try await api.stopMonitor(monitor.id)
            monitors.removeAll { $0.id == monitor.id }
            return nil
        } catch {
            await loadSide(review: false)
            return Notice("停不掉", error)
        }
    }

    func clearCommandResult() { commandResult = nil }
}

/// 会话摊平成的一行行：一段长回复拆成一块块，滑到哪儿画到哪儿。
struct ConversationLine: Identifiable, Equatable, Sendable {
    enum Content: Equatable, Sendable {
        case head(speaker: String, start: Date?, end: Date?)
        /// `source` 是整段原文，长按选字用。
        case block(Markdown.Block, source: String)
        case user(String, at: Date?)
        case notes([ConversationRow.Note])
    }

    var id: String
    var content: Content

    static func lines(_ rows: [ConversationRow]) -> [ConversationLine] {
        rows.flatMap { row -> [ConversationLine] in
            switch row.content {
            case .agent(let source, let blocks, let speaker, let start, let end):
                [ConversationLine(id: row.id, content: .head(speaker: speaker, start: start, end: end))]
                    + blocks.enumerated().map { ConversationLine(id: "\(row.id)/\($0.offset)", content: .block($0.element, source: source)) }
            case .user(let text, let at): [ConversationLine(id: row.id, content: .user(text, at: at))]
            case .notes(let notes): [ConversationLine(id: row.id, content: .notes(notes))]
            }
        }
    }
}
