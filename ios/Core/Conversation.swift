import Foundation

/// 会话画成的一行行。
struct ConversationRow: Identifiable, Equatable, Sendable {
    enum Content: Equatable, Sendable {
        /// `source` 是露在外面的正文，长按选字用。
        case agent(source: String, parts: [Part], speaker: String, start: Date?, end: Date?)
        case user(UserText, at: Date?)
        case notes([Note])
        case bot(BotInput)
    }

    /// 一颗气泡里的一截。
    enum Part: Equatable, Sendable {
        case prose([Markdown.Block])
        case process(ProcessKey, ProcessOutline.Line)
        case plan(ProcessKey, [Markdown.Block], source: String)
    }

    struct Note: Equatable, Sendable {
        var text: String
        var at: Date?
    }

    var id: String
    var content: Content
    /// 人说的那一句是凭哪几个凭据发来的。
    var clientKeys: [String] = []
}

enum Conversation {
    /// 一条会话此刻的全部素材。
    struct Source: Equatable, Sendable {
        var session: Session
        var output: String
        /// `output` 是哪一版（`SessionText`）。
        var cursor: String?
        var notices: [SessionNotice]
    }

    private struct Piece {
        var row: ConversationRow
        /// 排进时间线用的时刻；没有就跟着前一段。
        var time: Date
    }

    /// `process` = 电脑排好的执行过程；没有（老电脑）就只有正文。`bot` = 这是 Bot 的对话：系统送来的那几样画成它的样子，
    /// 话里提到的任务认出来。
    static func rows(_ sources: [Source], process: ProcessOutline? = nil, taskEndedAt: Date?, bot: Bool = false) -> [ConversationRow] {
        let turns = Dictionary(grouping: process?.turns ?? [], by: \.sessionId)
        // 最后一段没写收口时刻时看会话自己的收尾，再不然任务的；都没有就是还在说。
        return foldNotes(interleave(sources.map { thread($0, turns[$0.session.id] ?? [], end: $0.session.endedAt ?? taskEndedAt, bot: bot) }))
    }

    private struct Bubble {
        var turn: ProcessOutline.Turn?
        var text: String
        var id: String
        var start: Date?
        var end: Date?
    }

    /// 一回合从哪儿到哪儿，有执行过程的听电脑的：哪几段归它、哨兵叫醒并没并进来，它那边已经排过一遍。别的照自己的规则。
    private static func thread(_ source: Source, _ turns: [ProcessOutline.Turn], end: Date?, bot: Bool) -> [Piece] {
        let session = source.session
        let owner = Dictionary(turns.flatMap { turn in turn.segments.map { ($0, turn) } }, uniquingKeysWith: { $1 })
        var silent = turns.filter(\.segments.isEmpty)
        var pieces: [Piece] = []
        var bubble: Bubble?
        // 旁注先攒着，等这颗气泡收口再吐出来：它砸在一段话中间纯属偶然。
        var asides: [Piece] = []
        var previous: Date?
        var turn: String?
        var time = session.startedAt ?? .distantPast

        func add(_ id: String, _ content: ConversationRow.Content, at: Date?, keys: [String] = []) {
            if let at, at > time { time = at }
            pieces.append(Piece(row: ConversationRow(id: "\(session.id)/\(id)", content: content, clientKeys: keys), time: time))
        }
        func close(next: Date?) {
            if let done = bubble {
                let (source, parts) = split(done.text, done.turn, tasks: bot)
                if !parts.isEmpty {
                    let end = (done.end ?? next).flatMap { $0 >= done.start ?? .distantPast ? $0 : nil }
                    add(done.id, .agent(source: source, parts: parts, speaker: session.speaker, start: done.start, end: end), at: done.start)
                }
            }
            bubble = nil
            pieces += asides
            asides = []
        }
        func open(_ turn: ProcessOutline.Turn) {
            close(next: turn.at)
            bubble = Bubble(turn: turn, text: "", id: "~\(turn.id)", start: turn.at, end: turn.endedAt)
        }
        /// 一段正文都没有的回合：排在第 `index` 段前面的那几个。
        func speakless(before index: Int) {
            while let next = silent.first, (next.after ?? -1) < index {
                silent.removeFirst()
                open(next)
            }
        }

        for (index, segment) in Transcript.numbered(source.output) {
            speakless(before: index)
            let id = segment.seq.map { "#\($0)" } ?? "\(index)"
            let at = segment.at.flatMap(Instant.parse)
            if let mine = owner[index] {
                if bubble?.turn?.id != mine.id { open(mine) }
                // 并进来的叫醒不是正文。
                if segment.kind == .agent { bubble!.text += segment.raw ?? "\n\n\(segment.text)" }
                turn = segment.turnStartedAt ?? turn
                continue
            }
            let input = bot ? BotInput(segment, at) : nil
            // 落在一回合中间的话，跟旁注一样等它说完。
            let inside = bubble?.turn?.segments.last.map { index < $0 } ?? false
            switch segment.kind {
            case .agent:
                let ended = segment.endedAt.flatMap(Instant.parse)
                // 电脑上已经收口的那一回合不再往里接。
                if bubble != nil, bubble?.turn?.endedAt == nil {
                    bubble!.text += segment.raw ?? "\n\n\(segment.text)"
                    if ended != nil { bubble!.end = ended }
                    continue
                }
                close(next: at)
                // 一个回合的头一段从回合起点算，被插话劈开的后几段从自己开口算。
                let opens = segment.turnStartedAt != nil && segment.turnStartedAt != turn
                let start = opens ? segment.turnStartedAt.flatMap(Instant.parse) : at ?? previous ?? session.startedAt
                turn = segment.turnStartedAt ?? turn
                bubble = Bubble(text: segment.raw ?? segment.text, id: id, start: start, end: ended)
            case .system where bubble != nil && (inside || segment.aside == true):
                asides.append(Piece(row: ConversationRow(id: "\(session.id)/\(id)", content: input.map { .bot($0) } ?? note(segment.text, at)), time: at ?? time))
            case .system, .user:
                close(next: at)
                if let input { add(id, .bot(input), at: at) }
                else if segment.kind == .system || segment.bySystem == true { add(id, note(segment.text, at), at: at) }
                else { add(id, .user(UserText(segment.text), at: at), at: at, keys: segment.clientKeys ?? []) }
                if segment.aside != true, let at { previous = at }
            }
        }
        speakless(before: .max)
        close(next: end)
        // 还在跑的，上游在重试这类话写在它此刻那一行里了。
        let notices = session.endedAt == nil && turns.contains { $0.endedAt == nil } ? [] : source.notices
        for (index, notice) in notices.sorted(by: { $0.at < $1.at }).enumerated() {
            add("notice-\(index)", note(notice.text, Instant.parse(notice.at)), at: Instant.parse(notice.at))
        }
        return pieces
    }

    /// 正文按那几行过程摆的位置切开；收进过程里的那截不露在外面。
    private static func split(_ text: String, _ turn: ProcessOutline.Turn?, tasks: Bool) -> (source: String, parts: [ConversationRow.Part]) {
        var parts: [ConversationRow.Part] = []
        var said: [String] = []
        var rest = text[...]
        var passed = 0
        func say(_ prose: Substring) {
            let prose = prose.trimmed
            guard !prose.isEmpty else { return }
            said.append(prose)
            parts.append(.prose(Markdown.parse(prose, tasks: tasks)))
        }
        for line in turn?.lines ?? [] {
            // 数的是看得见的字：接缝上有几个空行，两边不保证一样。
            var cut = rest.startIndex
            while cut < rest.endIndex, passed < line.chars {
                let unit = rest.utf16[cut]
                if unit != 0x20 && unit != 0x09 && unit != 0x0A && unit != 0x0D { passed += 1 }
                cut = rest.utf16.index(after: cut)
            }
            if !line.folds { say(rest[..<cut]) }
            rest = rest[cut...]
            let key = ProcessKey(turn: turn!.id, line: line.id)
            parts.append(line.plan.map { .plan(key, Markdown.parse($0, tasks: tasks), source: $0) } ?? .process(key, line))
        }
        say(rest)
        return (said.joined(separator: "\n\n"), parts)
    }

    private static func note(_ text: String, _ at: Date?) -> ConversationRow.Content {
        .notes([ConversationRow.Note(text: (text.hasPrefix("〔系统〕") ? String(text.dropFirst(4)) : text).trimmed, at: at)])
    }

    /// 几条会话（执行者的、审查者的）按时间排到一起，各自内部的先后不动。
    private static func interleave(_ threads: [[Piece]]) -> [ConversationRow] {
        var heads = Array(repeating: 0, count: threads.count)
        var rows: [ConversationRow] = []
        while let next = threads.indices.filter({ heads[$0] < threads[$0].count }).min(by: { threads[$0][heads[$0]].time < threads[$1][heads[$1]].time }) {
            rows.append(threads[next][heads[next]].row)
            heads[next] += 1
        }
        return rows
    }

    /// 挨在一起的几条系统的话并成一处，不让它们把会话挤开。
    private static func foldNotes(_ rows: [ConversationRow]) -> [ConversationRow] {
        rows.reduce(into: []) { out, row in
            if case .notes(let more) = row.content, let last = out.last, case .notes(let notes) = last.content {
                out[out.count - 1].content = .notes(notes + more)
            } else { out.append(row) }
        }
    }
}

/// 人说的话露给人看的样子：给智能体认的记号不露出来，附件清单单独拿出来画。
struct UserText: Equatable, Sendable {
    var text: String
    var attachments: [String]

    init(text: String, attachments: [String]) { self.text = text; self.attachments = attachments }

    init(_ raw: String) {
        let (body, paths) = AttachmentText.parse(raw.hasPrefix("【答复】\n") ? String(raw.dropFirst(5)) : raw)
        text = Annotations.display(body) ?? body
        attachments = paths
    }
}

/// 电脑上在页面里圈的批注，发过来是一大段给智能体看的话；给人看只留意见。
enum Annotations {
    static func display(_ text: String) -> String? {
        let value = text.trimmed
        guard value.hasPrefix("页面批注批次 "), value.contains("<preview_page_data") else { return nil }
        var items: [String] = []
        var number: String?
        for line in Transcript.lines(value) {
            if let head = line.prefixMatch(of: /批注 #(\d+)（/) { number = String(head.1); continue }
            guard let at = number, line.hasPrefix("用户意见：") else { continue }
            guard let comment = try? JSONDecoder().decode(String.self, from: Data(line.dropFirst(5).utf8)) else { return nil }
            items.append("#\(at) \(comment)")
            number = nil
        }
        return items.isEmpty ? nil : (["页面批注 · \(items.count) 条"] + items).joined(separator: "\n")
    }
}
