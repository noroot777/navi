import Foundation
import Observation

/// 弹给人看的一句话。
struct Notice: Equatable {
    var title: String
    var message: String

    init(_ title: String, _ message: String) { self.title = title; self.message = message }
    init(_ title: String, _ error: any Error) { self.init(title, error.said) }
}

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
    /// 等它开口的那一段写什么。
    private(set) var thinking: String?
    /// 点开了哪几行执行过程。
    let steps: ProcessSteps
    private(set) var pending: [PendingMessage] = []
    /// 刚发的那句已经画在会话里，等它开跑的这一小会儿不再排一遍。
    var waiting: [PendingMessage] { pending.filter { UserText.display($0.text).trimmed != echo?.text } }
    private(set) var monitors: [Monitor] = []
    /// 还会到点再跑的那条定时。
    private(set) var schedule: Schedule?
    private(set) var rounds: [ReviewRound] = []
    /// 审查记录没读全的原因；读到的那些照样摆着。
    private(set) var reviewProblem: String?
    /// 斜杠命令当场给的结果，不进会话。
    private(set) var commandResult: [Markdown.Block]?
    /// 刚发出去、会话里还没记下的那一句。
    private(set) var echo: Echo?
    private(set) var sending = false
    /// 答上了的是哪一次提问。
    private var answered: String?

    struct Echo: Equatable {
        var text: String
        /// 发的时候会话里有几句人说的。
        var after: Int
        /// 发的时候带的凭据；答提问的那种没有。
        var key: String?

        /// 会话里记下了没有。电脑记了凭据就按凭据认，别处同时说的话不算；老电脑不记，只能数：多出一句就是它。
        func recorded(turns: Int, keys: Set<String>) -> Bool {
            if let key, !keys.isEmpty { keys.contains(key) } else { turns > after }
        }
    }

    @ObservationIgnored private var sources: [Conversation.Source] = []
    @ObservationIgnored private var process: ProcessOutline?
    /// 那台电脑还不会给执行过程：问过一次就不再问，会话照常。
    @ObservationIgnored private var processless = false
    @ObservationIgnored private var drawn: (sources: [Conversation.Source], turns: [ProcessOutline.Turn]?, end: Date?)?
    @ObservationIgnored private var userTurns = 0
    /// 正文只有单取这条任务时才有，列表再新也不顶它：另算先后。
    @ObservationIgnored private var bodyReads = Reads()
    @ObservationIgnored private var talk = Reads()
    /// 每条会话的正文是哪一趟读来的；`unsure` 及以前读的不再接着用。
    @ObservationIgnored private var fetched: [String: Int] = [:]
    @ObservationIgnored private var unsure = 0
    @ObservationIgnored private var pendingReads = Reads()
    @ObservationIgnored private var monitorReads = Reads()
    @ObservationIgnored private var scheduleReads = Reads()
    @ObservationIgnored private var reviewReads = Reads()
    /// 审查记在两处，各留各的最近一份：一处没读成，不带走另一处的。
    @ObservationIgnored private var older: OlderReviews?
    @ObservationIgnored private var runs: ReviewRuns?
    /// 上一趟没读成，慢拍里接着试。
    @ObservationIgnored private var stale = false

    /// 会话多久拉一次；待发送、哨兵、审查慢两拍。
    private static let every: Duration = .seconds(3)
    private static let slow = 3
    /// 收了尾的会话后来也会被补上几句（斜杠命令的结果、审查和哨兵的记录），它自己那一行却看不出变没变：隔一分钟整个重读。
    private static let whole = 20

    init(id: String, desk: Desk) {
        self.id = id
        self.desk = desk
        steps = ProcessSteps { [api = desk.api] in try await api.steps(id, $0, from: $1, count: $2) }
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
            let wholeBeat = beat % Self.whole == 0
            if live || slowBeat { await sync() }
            if live || wholeBeat || (slowBeat && stale) { await pull(all: wholeBeat) }
            if slowBeat { await loadSide(review: live || rounds.contains { $0.verdict == .running } || beat % (Self.slow * 3) == 0) }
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
        let turn = desk.tick(), mine = bodyReads.begin()
        do {
            var full = try await api.task(id)
            let text = full.body
            full.body = nil
            desk.put(full, read: turn)
            if bodyReads.land(mine), body != text { body = text }
        } catch let error as APIError where error.status == 404 { desk.drop(task: id, read: turn) }
        // 断没断、断在哪一头，由列表那一轮去认。
        catch { if !Task.isCancelled, desk.trouble == nil { await desk.refresh() } }
    }

    /// 平时收了尾的会话不重读。`all` = 手上的都不作数了：这之前读的（包括还在途的那几趟）谁也别再接着用。
    func pull(all: Bool) async {
        if all { unsure = talk.issued }
        let turn = talk.begin()
        do {
            // 过程先到手再读正文：它说的「第几段」，正文里一定已经有了。
            async let outline = outline()
            let sessions = try await api.sessions(id)
            let (process, missed) = await outline
            let read = fetched, usable = unsure
            let held = Dictionary(sources.map { ($0.session.id, $0) }, uniquingKeysWith: { $1 })
            // 过程那边变了，正文多半也改过：旧正文配不上新位置，跟着重读。
            let moved = Self.moved(self.process, process)
            let had = held.filter { read[$0.key] ?? 0 > usable && !moved.contains($0.key) }
            let api = api
            let found = try await withThrowingTaskGroup(of: (Int, Conversation.Source).self) { group in
                for (index, session) in sessions.enumerated() {
                    if session.endedAt != nil, let same = had[session.id], same.session == session {
                        group.addTask { (index, same) }
                        continue
                    }
                    group.addTask {
                        async let output = api.output(session.id)
                        async let notices = try? api.notices(session.id)
                        return (index, Conversation.Source(session: session, output: try await output, notices: await notices ?? held[session.id]?.notices ?? []))
                    }
                }
                var found: [(Int, Conversation.Source)] = []
                for try await one in group { found.append(one) }
                return found.sorted { $0.0 < $1.0 }.map(\.1)
            }
            guard talk.land(turn) else { return }
            sources = found
            self.process = process
            fetched = Dictionary(found.map { ($0.session.id, had[$0.session.id] == $0 ? read[$0.session.id] ?? turn : turn) }, uniquingKeysWith: { $1 })
            await draw()
            loaded = true
            stale = missed
            if problem != nil { problem = nil }
            if let process { await steps.follow(process) }
        } catch {
            guard !Task.isCancelled, !(error is CancellationError), talk.land(turn) else { return }
            stale = true
            // 断线那一句顶上已经在说；这里只说「列表通、会话不通」。
            problem = desk.trouble == nil ? "会话没读到：\(error.said)" : nil
        }
    }

    /// 哪几条会话的过程跟手上那份不一样。
    private static func moved(_ old: ProcessOutline?, _ new: ProcessOutline?) -> Set<String> {
        let (old, new) = (Dictionary(grouping: old?.turns ?? [], by: \.sessionId), Dictionary(grouping: new?.turns ?? [], by: \.sessionId))
        return Set(old.keys).union(new.keys).filter { old[$0] != new[$0] }
    }

    /// 此刻的执行过程。`missed` = 这一趟没读到，还是手上那份。
    private func outline() async -> (ProcessOutline?, missed: Bool) {
        guard !processless else { return (nil, false) }
        let held = process
        do {
            let reply = try await api.process(id, have: held?.cursor)
            if let next = (held ?? ProcessOutline()).taking(reply) { return (next, false) }
            // 接不上手上那份：整份再要一次。
            return (ProcessOutline().taking(try await api.process(id, have: nil)), false)
        } catch {
            // 没有这个接口：直接连是 404，经 Hub 是 403，再不然答的不是这回事。
            if error is NotNavi || [403, 404].contains((error as? APIError)?.status) { processless = true; return (nil, false) }
            return (held, true)
        }
    }

    private func draw() async {
        let now = sources, process = process, end = task?.endedAt
        if thinking != process?.waiting { thinking = process?.waiting }
        if let drawn, drawn.sources == now, drawn.turns == process?.turns, drawn.end == end { return }
        drawn = (now, process?.turns, end)
        let made = await Self.compose(now, process, end)
        guard let drawn, drawn.sources == now, drawn.turns == process?.turns, drawn.end == end else { return }
        lines = made.lines
        let heard = made.userTurns > userTurns
        userTurns = made.userTurns
        // 排着的那条多半就是刚进会话的这一句，别等慢拍再收走。
        if heard, !pending.isEmpty { Task { await loadSide(review: false) } }
        if let echo, echo.recorded(turns: made.userTurns, keys: made.keys) { self.echo = nil }
    }

    @concurrent private static func compose(_ sources: [Conversation.Source], _ process: ProcessOutline?, _ end: Date?) async -> (lines: [ConversationLine], userTurns: Int, keys: Set<String>) {
        let rows = Conversation.rows(sources, process: process, taskEndedAt: end)
        return (ConversationLine.lines(rows), rows.count { if case .user = $0.content { true } else { false } }, Set(rows.flatMap(\.clientKeys)))
    }

    /// 几样各认各的先后：刚取消的那条、刚停的那个，不会被早先发出去的读取带回来。
    private func loadSide(review: Bool) async {
        // 定没定过时、审查记在哪儿，要先知道它是条什么任务。
        if task == nil { await sync() }
        // 没定过时的不去问。
        let timed = task?.scheduleId != nil, free = task?.workflowMode == "free"
        let turns = (pending: pendingReads.begin(), monitors: monitorReads.begin(), schedule: scheduleReads.begin(), review: reviewReads.begin())
        async let pending = try? api.pending(id)
        async let monitors = try? api.monitors(id)
        async let schedule = timed ? try? api.schedule(id) : nil
        async let older = review ? attempt { [api, id] in try await api.olderReviews(id) } : nil
        async let runs = review && free ? attempt { [api, id] in try await api.reviewRuns(id) } : nil
        let (p, m, s, found) = await (pending, monitors, schedule, (older, runs))
        if let p, pendingReads.land(turns.pending), self.pending != p { self.pending = p }
        if let m = m?.filter(\.running), monitorReads.land(turns.monitors), self.monitors != m { self.monitors = m }
        if !timed || s != nil, scheduleReads.land(turns.schedule) {
            let now = s?.enabled == true ? s : nil
            if self.schedule != now { self.schedule = now }
        }
        if review, !Task.isCancelled, reviewReads.land(turns.review) { take(found.0, found.1) }
    }

    private func take(_ older: Result<OlderReviews, any Error>?, _ runs: Result<ReviewRuns, any Error>?) {
        var missed: (any Error)?
        switch older { case .success(let found): self.older = found; case .failure(let error): missed = error; case nil: break }
        switch runs { case .success(let found): self.runs = found; case .failure(let error): missed = error; case nil: break }
        let now = ReviewRound.shown(older: self.older, runs: self.runs)
        if rounds != now { rounds = now }
        // 断线那一句顶上已经在说。
        let problem = desk.trouble == nil ? missed.map { "审查记录没读全：\($0.said)" } : nil
        if reviewProblem != problem { reviewProblem = problem }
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
        let key = UUID().uuidString
        if at == nil, task?.isLive != true { echo = Echo(text: text, after: userTurns, key: key) }
        do {
            let result = try await api.reply(id, text, at: at, key: key)
            if result.command == true {
                echo = nil
                // 写进会话的那一份要把会话重读一遍才看得到。
                if result.recorded != true, let said = result.text, !said.isEmpty { commandResult = Markdown.parse(said) }
            } else if result.scheduled == true {
                echo = nil
                pendingReads.wrote()
                if let message = result.message, !pending.contains(where: { $0.id == message.id }) { pending.append(message) }
            }
            async let list = desk.refresh()
            async let talk: Void = pull(all: true)
            async let side: Void = loadSide(review: false)
            _ = await (list, talk, side)
            return nil
        } catch {
            echo = nil
            restore(text)
            return Notice(at == nil ? "没发出去" : "没定上", error)
        }
    }

    /// 这一次已经答过了，等它把问题收走。老电脑分不出是哪一次：答完重拉过列表，问题还在就是又问了一遍。
    func hasAnswered(_ task: TaskItem) -> Bool { task.questionOccurrence != nil && task.questionOccurrence == answered }

    /// 答它问的那几件事。答上了先贴进会话，等它把话接走；前面还有人在跑就是排着，底下会列出来。
    func answer(_ answer: Answer) async -> Notice? {
        let after = userTurns
        do {
            let result = try await api.answer(id, answer)
            answered = answer.questionOccurrence
            if result.queued != true { echo = Echo(text: answer.answer, after: after) }
            async let list = desk.refresh()
            async let talk: Void = pull(all: true)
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
            pendingReads.wrote()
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
            scheduleReads.wrote()
            schedule = nil
            await sync()
            return nil
        } catch { return Notice("没能取消定时", error) }
    }

    func stop(_ monitor: Monitor) async -> Notice? {
        do {
            try await api.stopMonitor(monitor.id)
            monitorReads.wrote()
            monitors.removeAll { $0.id == monitor.id }
            // 停掉这件事也记进了会话。
            await pull(all: true)
            return nil
        } catch {
            await loadSide(review: false)
            return Notice("停不掉", error)
        }
    }

    func clearCommandResult() { commandResult = nil }
}

private func attempt<T: Sendable>(_ work: @Sendable () async throws -> T) async -> Result<T, any Error> {
    do { return .success(try await work()) } catch { return .failure(error) }
}

/// 会话摊平成的一行行：一段长回复拆成一块块，滑到哪儿画到哪儿。
struct ConversationLine: Identifiable, Equatable, Sendable {
    enum Content: Equatable, Sendable {
        case head(speaker: String, start: Date?, end: Date?)
        /// `source` 是整段原文，长按选字用。
        case block(Markdown.Block, source: String)
        case process(ProcessKey, ProcessOutline.Line)
        /// 计划书的头一行，正文跟在后面。
        case plan
        case user(String, at: Date?)
        case notes([ConversationRow.Note])
    }

    var id: String
    var content: Content

    static func lines(_ rows: [ConversationRow]) -> [ConversationLine] {
        rows.flatMap { row -> [ConversationLine] in
            switch row.content {
            case .agent(let source, let parts, let speaker, let start, let end):
                [ConversationLine(id: row.id, content: .head(speaker: speaker, start: start, end: end))] + lines(parts, source, row.id)
            case .user(let text, let at): [ConversationLine(id: row.id, content: .user(text, at: at))]
            case .notes(let notes): [ConversationLine(id: row.id, content: .notes(notes))]
            }
        }
    }
    private static func lines(_ parts: [ConversationRow.Part], _ source: String, _ row: String) -> [ConversationLine] {
        // 正文接着数，不按截数：前面多出一行过程，后面那些行还是它们自己。
        var count = 0
        func blocks(_ blocks: [Markdown.Block], _ source: String) -> [ConversationLine] {
            blocks.map { block in
                defer { count += 1 }
                return ConversationLine(id: "\(row)/\(count)", content: .block(block, source: source))
            }
        }
        return parts.flatMap { part in
            switch part {
            case .prose(let prose): blocks(prose, source)
            case .process(let key, let line): [ConversationLine(id: "\(row)/\(key.line)~", content: .process(key, line))]
            case .plan(let key, let plan, let source): [ConversationLine(id: "\(row)/\(key.line)~", content: .plan)] + blocks(plan, source)
            }
        }
    }
}
