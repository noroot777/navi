import Foundation

/// 会话画成的一行行。
struct ConversationRow: Identifiable, Equatable, Sendable {
    enum Content: Equatable, Sendable {
        case agent(source: String, blocks: [Markdown.Block], speaker: String, start: Date?, end: Date?)
        case user(UserText, at: Date?)
        case notes([Note])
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
        var notices: [SessionNotice]
    }

    private struct Piece {
        var row: ConversationRow
        /// 排进时间线用的时刻；没有就跟着前一段。
        var time: Date
    }

    static func rows(_ sources: [Source], taskEndedAt: Date?) -> [ConversationRow] {
        // 最后一段没写收口时刻时看会话自己的收尾，再不然任务的；都没有就是还在说。
        foldNotes(interleave(sources.map { thread($0, end: $0.session.endedAt ?? taskEndedAt) }))
    }

    private static func thread(_ source: Source, end: Date?) -> [Piece] {
        let session = source.session
        var pieces: [Piece] = []
        var bubble: (text: String, id: String, start: Date?, end: Date?)?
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
            if let done = bubble, !done.text.trimmed.isEmpty {
                let end = (done.end ?? next).flatMap { $0 >= done.start ?? .distantPast ? $0 : nil }
                add(done.id, .agent(source: done.text.trimmed, blocks: Markdown.parse(done.text), speaker: session.speaker, start: done.start, end: end), at: done.start)
            }
            bubble = nil
            pieces += asides
            asides = []
        }

        for (index, segment) in Transcript.parse(source.output).enumerated() {
            let id = segment.seq.map { "#\($0)" } ?? "\(index)"
            let at = segment.at.flatMap(Instant.parse)
            switch segment.kind {
            case .agent:
                let ended = segment.endedAt.flatMap(Instant.parse)
                if bubble != nil {
                    bubble!.text += segment.raw ?? "\n\n\(segment.text)"
                    if ended != nil { bubble!.end = ended }
                    continue
                }
                // 一个回合的头一段从回合起点算，被插话劈开的后几段从自己开口算。
                let opens = segment.turnStartedAt != nil && segment.turnStartedAt != turn
                let start = opens ? segment.turnStartedAt.flatMap(Instant.parse) : at ?? previous ?? session.startedAt
                turn = segment.turnStartedAt ?? turn
                bubble = (segment.raw ?? segment.text, id, start, ended)
            case .system where segment.aside == true && bubble != nil:
                asides.append(Piece(row: ConversationRow(id: "\(session.id)/\(id)", content: note(segment.text, at)), time: at ?? time))
            case .system, .user:
                close(next: at)
                if segment.kind == .system || segment.bySystem == true { add(id, note(segment.text, at), at: at) }
                else { add(id, .user(UserText(segment.text), at: at), at: at, keys: segment.clientKeys ?? []) }
                if segment.aside != true, let at { previous = at }
            }
        }
        close(next: end)
        for (index, notice) in source.notices.sorted(by: { $0.at < $1.at }).enumerated() {
            add("notice-\(index)", note(notice.text, Instant.parse(notice.at)), at: Instant.parse(notice.at))
        }
        return pieces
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
