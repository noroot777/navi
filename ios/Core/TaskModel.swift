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
    /// 这条是 Bot 的对话：没有审查，系统送来的话另有样子。
    let bot: Bool

    private(set) var body: UserText?
    private(set) var lines: [ConversationLine] = []
    private(set) var stretches: [Stretch] = []
    /// 会话读成过一次没有。没读成之前，空的不等于「还没有输出」。
    private(set) var loaded = false
    private(set) var problem: String?
    /// 画出来的正文到了哪一轮：那一轮说完的时刻，电脑给的原样。
    private(set) var shownThrough: String?
    /// 话里提到的任务。
    private(set) var mentioned: Set<String> = []
    /// 等它开口的那一段写什么。
    private(set) var thinking: String?
    /// 点开了哪几行执行过程。
    let steps: ProcessSteps
    private(set) var pending: [PendingMessage] = []
    /// 刚发的那句已经画在会话里，等它开跑的这一小会儿不再排一遍。
    var waiting: [PendingMessage] { pending.filter { UserText(text: UserText($0.text).text, attachments: $0.attachments) != echo?.said } }
    private(set) var monitors: [Monitor] = []
    /// 还会到点再跑的那条定时。
    private(set) var schedule: Schedule?
    let review: ReviewBoard
    /// 斜杠命令当场给的结果，不进会话。
    private(set) var commandResult: [Markdown.Block]?
    /// 刚发出去、会话里还没记下的那一句。
    private(set) var echo: Echo?
    private(set) var sending = false
    /// 答上了的是哪一次提问。
    private var answered: String?

    struct Echo: Equatable {
        var said: UserText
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
    /// 会话里切过几刀。
    @ObservationIgnored private var cuts = 0
    /// 压缩要过一会儿才完，成没成都问电脑；记的是哪一次发的。
    @ObservationIgnored private var compacting: String?
    /// 正文只有单取这条任务时才有，列表再新也不顶它：另算先后。
    @ObservationIgnored private var bodyReads = Reads()
    @ObservationIgnored private var talk = Reads()
    /// 每条会话的正文是哪一趟读来的、当时是哪一版；`unsure` 及以前读的不再接着用。
    @ObservationIgnored private var fetched: [String: (turn: Int, version: String?)] = [:]
    @ObservationIgnored private var unsure = 0
    @ObservationIgnored private var pendingReads = Reads()
    @ObservationIgnored private var monitorReads = Reads()
    @ObservationIgnored private var scheduleReads = Reads()
    /// 上一趟没读成，慢拍里接着试。
    @ObservationIgnored private var stale = false

    /// 会话多久拉一次；待发送、哨兵、审查慢两拍。
    private static let every: Duration = .seconds(3)
    private static let slow = 3
    /// 收了尾的会话后来也会被补上几句（斜杠命令的结果、审查和哨兵的记录），它自己那一行却看不出变没变：隔一分钟整个重读。
    private static let whole = 20

    init(id: String, desk: Desk, bot: Bool = false) {
        self.id = id
        self.desk = desk
        self.bot = bot
        steps = ProcessSteps { [api = desk.api] in try await api.steps(id, $0, from: $1, count: $2) }
        review = desk.review(id)
    }

    /// 审查那一块几次打开共用一个，重读任务归正开着的这一页。
    private func takeReview() { if !bot { review.resync = { [weak self] in await self?.sync() } } }

    private var api: API { desk.api }
    private var task: TaskItem? { desk.task(id) }

    /// 看着这一页的时候一直转。任务状态一变就从头来一轮：收尾那一段、刚被投递出去的排队消息，都在那一刻落定。
    func watch() async {
        takeReview()
        desk.strays.doubt()
        async let text: Void = sync()
        async let talk: Void = pull(all: true)
        async let side: Void = loadSide(review: true)
        async let names: Void = seek()
        _ = await (text, talk, side, names)
        var beat = 0
        while !Task.isCancelled {
            do { try await Task.sleep(for: Self.every) } catch { return }
            beat += 1
            if !bot { await review.recheck() }
            let live = task?.isLive == true || task?.verifyRound != nil || review.isRunning
            let slowBeat = beat % Self.slow == 0
            let wholeBeat = beat % Self.whole == 0
            if live || slowBeat { await sync() }
            // 定时、派出的任务都会叫醒 Bot，两拍之间可能已经说完了一整轮。
            if live || wholeBeat || (slowBeat && (stale || bot)) { await pull(all: wholeBeat) }
            if slowBeat {
                await loadSide(review: live || beat % (Self.slow * 3) == 0)
                await seek()
            }
        }
    }

    func refresh() async {
        takeReview()
        async let list = desk.refresh()
        async let text: Void = sync()
        async let talk: Void = pull(all: true)
        async let side: Void = loadSide(review: true)
        _ = await (list, text, talk, side)
        desk.strays.doubt()
        await seek()
    }

    /// 话里提到的任务此刻怎么样。断着线就不问，连上了会从头核一遍。
    private func seek() async {
        if desk.trouble == nil { await desk.strays.seek(mentioned, besides: desk.tasks) }
    }

    /// 这一条任务自己的状态和正文；列表那边拉得慢。
    private func sync() async {
        let turn = desk.tick(), mine = bodyReads.begin()
        do {
            let full = try await api.task(id)
            var item = full.item
            let text = item.body.map { UserText($0) }
            item.body = nil
            if text?.attachments.isEmpty == false { await desk.learnUploads() } else { await desk.relearnUploads() }
            // 停没停在检查点跟着这一份状态走：先放好，入口才不会在两样之间闪一下。
            if bodyReads.land(mine) {
                if review.hold != full.hold { review.hold = full.hold }
                if body != text { body = text }
            }
            desk.put(item, read: turn)
        } catch let error as APIError where error.status == 404 { desk.drop(task: id, read: turn) }
        // 断没断、断在哪一头，由列表那一轮去认。
        catch {
            if !Task.isCancelled, desk.trouble == nil { await desk.refresh() }
        }
    }

    /// 平时收了尾的会话不重读。`all` = 手上的都不作数了：这之前读的（包括还在途的那几趟）谁也别再接着用。
    func pull(all: Bool) async {
        if all { unsure = talk.issued }
        let turn = talk.begin(), compacting = compacting
        do {
            // 先问压完没有再读正文：压完的那条线，正文里一定已经有了。
            let compacted = await isCompacted()
            // 过程先到手再读正文：它说的「第几段」，正文里一定已经有了。
            async let outline = outline()
            let sessions = try await api.sessions(id)
            let (process, missed) = await outline
            let read = fetched, usable = unsure
            let held = Dictionary(sources.map { ($0.session.id, $0) }, uniquingKeysWith: { $1 })
            // 电脑说得出版本的，不是这一版就重读；老电脑说不出，等下一次整个重读。
            let texts = process?.texts
            let had = held.filter { id, _ in read[id].map { $0.turn > usable && (texts == nil || $0.version != nil && $0.version == texts?[id]) } ?? false }
            let api = api
            let found = try await withThrowingTaskGroup(of: (Int, Conversation.Source).self) { group in
                for (index, session) in sessions.enumerated() {
                    if session.endedAt != nil, let same = had[session.id], same.session == session {
                        group.addTask { (index, same) }
                        continue
                    }
                    group.addTask {
                        async let output = api.output(session.id, after: held[session.id].map { SessionText(text: $0.output, cursor: $0.cursor) })
                        async let notices = try? api.notices(session.id)
                        let text = try await output
                        return (index, Conversation.Source(session: session, output: text.text, cursor: text.cursor, notices: await notices ?? held[session.id]?.notices ?? []))
                    }
                }
                var found: [(Int, Conversation.Source)] = []
                for try await one in group { found.append(one) }
                return found.sorted { $0.0 < $1.0 }.map(\.1)
            }
            guard talk.land(turn) else { return }
            sources = found
            self.process = process
            fetched = Dictionary(found.map { one in
                let id = one.session.id
                return (id, (had[id] == one ? read[id] : nil) ?? (turn, texts?[id]))
            }, uniquingKeysWith: { $1 })
            await draw()
            loaded = true
            stale = missed
            if problem != nil { problem = nil }
            if compacted, self.compacting == compacting { self.compacting = nil; commandResult = nil }
            if let process { await steps.follow(process) }
        } catch {
            guard !Task.isCancelled, !(error is CancellationError), talk.land(turn) else { return }
            stale = true
            // 断线那一句顶上已经在说；这里只说「列表通、会话不通」。
            problem = desk.trouble == nil ? "会话没读到：\(error.said)" : nil
        }
    }

    /// 等着的那次压缩了结了没有：压好了、没压成、没什么可压都算。没问到就接着等。
    private func isCompacted() async -> Bool {
        guard compacting != nil, let bot = desk.bots.bot(talking: id), let context = try? await api.context(of: bot.id) else { return false }
        return !context.compacting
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
        let made = await Self.compose(now, process, end, bot)
        // 先知道附件放在哪儿再画，图不会先冒成一个文件名。
        if made.lines.contains(where: { if case .user(let said, _) = $0.content { !said.attachments.isEmpty } else { false } }) { await desk.learnUploads() }
        guard let drawn, drawn.sources == now, drawn.turns == process?.turns, drawn.end == end else { return }
        lines = made.lines
        stretches = made.stretches
        shownThrough = now.compactMap(\.session.lastTurnEnd).max()
        if mentioned != made.mentioned {
            mentioned = made.mentioned
            Task { await seek() }
        }
        cuts = made.cuts
        let heard = made.userTurns > userTurns
        userTurns = made.userTurns
        // 排着的那条多半就是刚进会话的这一句，别等慢拍再收走。
        if heard, !pending.isEmpty { Task { await loadSide(review: false) } }
        if let echo, echo.recorded(turns: made.userTurns, keys: made.keys) { self.echo = nil }
        forgetSent(made.keys)
    }

    private struct Made: Sendable {
        var lines: [ConversationLine]
        var stretches: [Stretch]
        var userTurns = 0
        var cuts = 0
        var keys: Set<String>
        var mentioned: Set<String> = []
    }

    @concurrent private static func compose(_ sources: [Conversation.Source], _ process: ProcessOutline?, _ end: Date?, _ bot: Bool) async -> Made {
        let rows = Conversation.rows(sources, process: process, taskEndedAt: end, bot: bot)
        let lines = ConversationLine.lines(rows)
        var made = Made(lines: lines, stretches: Stretch.cut(lines), keys: Set(rows.flatMap(\.clientKeys)))
        for row in rows {
            switch row.content {
            case .user: made.userTurns += 1
            case .bot(.cut): made.cuts += 1
            case .bot(.wake(let reports, _)): made.mentioned.formUnion(reports.map(\.task))
            case .agent(let source, let parts, _, _, _) where bot:
                // 计划书摆在正文外头，不在 `source` 里。
                for text in [source] + parts.compactMap({ if case .plan(_, _, let plan) = $0 { plan } else { nil } }) { made.mentioned.formUnion(TaskRef.ids(text)) }
            case .agent, .notes, .bot(.errand): break
            }
        }
        return made
    }

    /// 几样各认各的先后：刚取消的那条、刚停的那个，不会被早先发出去的读取带回来。
    private func loadSide(review reviewing: Bool) async {
        // 定没定过时、审查记在哪儿，要先知道它是条什么任务。
        if task == nil { await sync() }
        // 没定过时的不去问。
        let timed = task?.scheduleId != nil
        let turns = (pending: pendingReads.begin(), monitors: monitorReads.begin(), schedule: scheduleReads.begin())
        async let pending = try? api.pending(id)
        async let monitors = try? api.monitors(id)
        async let schedule = timed ? try? api.schedule(id) : nil
        async let review: Void? = reviewing && !bot ? self.review.load() : nil
        let (p, m, s, _) = await (pending, monitors, schedule, review)
        if let p, pendingReads.land(turns.pending) {
            if self.pending != p { self.pending = p }
            forgetSent(Set(p.compactMap(\.clientKey)))
        }
        if let m = m?.filter(\.running), monitorReads.land(turns.monitors), self.monitors != m { self.monitors = m }
        if !timed || s != nil, scheduleReads.land(turns.schedule) {
            let now = s?.enabled == true ? s : nil
            if self.schedule != now { self.schedule = now }
        }
    }

    // MARK: 说一句

    private var draftKey: String { "reply:\(id)" }
    var draft: String {
        get { desk.drafts[draftKey] }
        set { desk.drafts[draftKey] = newValue }
    }
    var tray: Tray { desk.drafts.tray(draftKey) }
    /// 有话可发，附件也都传完了。
    var ready: Bool { !(draft.trimmed.isEmpty && tray.isEmpty) && tray.settled && !sending }

    private func restore(_ text: String) {
        guard !text.isEmpty else { return }
        let typed = draft
        draft = typed.trimmed.isEmpty ? text : "\(text)\n\n\(typed)"
    }

    /// 刚才说不准的那一句其实到了：放回来的那份还没动过，就收走。
    private func forgetSent(_ keys: Set<String>) {
        guard !sending, let last = desk.drafts.unsure[draftKey], keys.contains(last.key) else { return }
        desk.drafts.unsure[draftKey] = nil
        guard draft.trimmed == last.text, tray.paths == last.paths, tray.settled else { return }
        draft = ""
        Tray.release(tray.take())
    }

    /// 带这个凭据的那一句到了电脑没有：不是在会话里，就是还排着。
    private func landed(_ key: String) async throws -> Bool {
        if try await api.pending(id).contains(where: { $0.clientKey == key }) { return true }
        for session in try await api.sessions(id) where Transcript.parse(try await api.output(session.id).text).contains(where: { $0.clientKeys?.contains(key) == true }) { return true }
        return false
    }

    /// 说不准的那一句问出来是到了，跟当场就有回音的一样收尾。
    private func arrived(_ key: String, _ files: [Tray.Item]) async {
        desk.drafts.unsure[draftKey] = nil
        Tray.release(files)
        await reload()
        if !bot, !pending.contains(where: { $0.clientKey == key }) { desk.ran() }
    }

    private func reload() async {
        async let list = desk.refresh()
        async let talk: Void = pull(all: true)
        async let side: Void = loadSide(review: false)
        _ = await (list, talk, side)
    }

    /// 发出去；`at` 是定时的那个时刻。没发成，字和附件放回输入框。
    func send(at: Date? = nil) async -> Notice? {
        guard ready else { return nil }
        let typed = draft.trimmed, files = tray.take(), paths = files.compactMap(\.path)
        var text = typed, agent: String?
        sending = true
        defer { sending = false }
        commandResult = nil
        compacting = nil
        draft = ""
        // 上回这一句断在路上、说不准到了没有：还是原来那个凭据，先看它到了没有，免得说两遍。
        let last = desk.drafts.unsure[draftKey].flatMap { $0.text == typed && $0.paths == paths ? $0 : nil }
        var key = last?.key ?? UUID().uuidString
        // 在跑的时候发的会先排着，没真发出去就不贴进会话。
        if at == nil, task?.isLive != true { echo = Echo(said: UserText(text: text, attachments: paths), after: userTurns, key: key) }
        do {
            if last != nil, try await landed(key) {
                await arrived(key, files)
                return nil
            }
            if bot, BotMention.suspects(typed) {
                let mention = BotMention(typed, types: try await api.executors().map(\.type))
                // 光点了名、一句话都没有的，原样发过去。
                if !(mention.text.isEmpty && paths.isEmpty) { (text, agent) = (mention.text, mention.agent) }
                echo?.said.text = text
            }
            // 刚查完它才到的，电脑按凭据认得出，只收一份；老电脑不认，靠上面那一查。
            var result = try await api.reply(id, text, attachments: paths, at: at, key: key, agent: agent)
            if last != nil, result.message?.canceled == true {
                // 上回那份到了，后来又被取消：这回是重新说一遍。
                key = UUID().uuidString
                echo?.key = key
                result = try await api.reply(id, text, attachments: paths, at: at, key: key, agent: agent)
            }
            desk.drafts.unsure[draftKey] = nil
            Tray.release(files)
            if result.command == true {
                echo = nil
                // 写进会话的那一份要把会话重读一遍才看得到。
                if result.recorded != true, let said = result.text, !said.isEmpty { commandResult = Markdown.parse(said) }
            } else if result.scheduled == true {
                echo = nil
                pendingReads.wrote()
                if let message = result.message, message.waiting, !pending.contains(where: { $0.id == message.id }) { pending.append(message) }
            } else if result.contextCommand != nil { echo = nil } else if !bot { desk.ran() }
            let before = cuts, said = result.contextCommand == nil ? nil : result.text.map { Markdown.parse($0) }
            // 压缩在后头做：先说一句，压完了收走。清空当场就完，会话里多了那条线就不用说。
            if result.pending == true { (commandResult, compacting) = (said, key) }
            await reload()
            if result.pending != true, let said, cuts == before { commandResult = said }
            return nil
        } catch {
            if error.unsure {
                desk.drafts.unsure[draftKey] = Drafts.Unsure(key: key, text: typed, paths: paths)
                if (try? await landed(key)) == true {
                    await arrived(key, files)
                    return nil
                }
            }
            echo = nil
            restore(typed)
            tray.putBack(files)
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
            if result.queued != true { echo = Echo(said: UserText(text: answer.answer, attachments: answer.attachments ?? []), after: after) }
            await reload()
            return nil
        } catch {
            // 多半是题已经换了：把新的那一问拿来。
            await desk.refresh()
            return Notice("答复没发出去", error)
        }
    }

    /// 从队列上取下来。`keep` = 把字和附件放回输入框。
    func cancel(_ message: PendingMessage, keep: Bool) async -> Notice? {
        do {
            try await api.cancelPending(message.id)
            pendingReads.wrote()
            pending.removeAll { $0.id == message.id }
            if keep {
                // 点过名的那个已经从话里摘走了，放回来要带上。
                restore((bot ? message.agent.map { "@\($0) " } ?? "" : "") + message.text.trimmed)
                if !message.attachments.isEmpty {
                    await desk.learnUploads()
                    tray.putBack(message.attachments, from: desk)
                }
            }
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

/// 会话摊平成的一行行：一段长回复拆成一块块，滑到哪儿画到哪儿。
struct ConversationLine: Identifiable, Equatable, Sendable {
    enum Content: Equatable, Sendable {
        case head(speaker: String, start: Date?, end: Date?)
        /// `source` 是整段原文，长按选字用。
        case block(Markdown.Block, source: String)
        case process(ProcessKey, ProcessOutline.Line)
        /// 计划书的头一行，正文跟在后面。
        case plan
        case user(UserText, at: Date?)
        case notes([ConversationRow.Note])
        case bot(BotInput)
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
            case .bot(let input): [ConversationLine(id: row.id, content: .bot(input))]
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
