import Foundation

/// 会话正文拆回一段段：智能体说的、人说的、系统说的。格式和规则同 shared/src/session-output.ts（写的一头在服务端），
/// scripts/test-core.mjs 拿同一批正文对两边的结果。
enum Transcript {
    struct Segment: Codable, Equatable, Sendable {
        enum Kind: String, Codable, Sendable { case agent, user, system }
        var kind: Kind
        var text: String
        var at: String?
        var endedAt: String?
        var seq: Int?
        var turnStartedAt: String?
        /// 盘上这段正文原样：被旁注劈开的几段按它接回去，一个字不差。
        var raw: String?
        /// 走真人回合的通道、话是后端写的。
        var bySystem: Bool?
        /// 时间线旁注：不拆气泡，也不开不收一个回合。
        var aside: Bool?
        /// 这一句是凭哪几个凭据发来的（发回复时带的 clientKey）：先画上去的那一句靠它认回自己。
        var clientKeys: [String]?
        /// Bot 的定时送来的，送来的时刻。
        var scheduledAt: String?
        /// Bot 对话的上下文在这里切了一刀。
        var cut: Cut?
    }

    struct Cut: Codable, Equatable, Sendable {
        var cut: String
        var trigger: String?
        var focus: String?

        /// 细线上写的那一句，同 web/src/bot/botFeedParts.tsx 的 BotCutLine。
        var label: String {
            (cut == "clear" ? "上下文已清空" : trigger == "auto" ? "较早的对话已自动压缩" : "较早的对话已压缩") + (focus.map { $0.isEmpty ? "" : " · \($0)" } ?? "")
        }
    }

    private struct Mark: Decodable {
        var t: String?
        var text: String?
        var at: String?
        var by: String?
        var aside: Bool
        var deleted: Bool
        var seq: Int?
        var turnStartedAt: String?
        var clientKeys: [String]
        var scheduledAt: String?
        var cut: Cut?

        private struct Schedule: Decodable { var scheduleId: String; var at: String }
        private struct Kind: Decodable { var kind: String }
        enum CodingKeys: CodingKey { case t, text, at, by, aside, deleted, seq, turnStartedAt, clientKey, clientKeys, botSchedule, notice }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            t = c.maybe(.t)
            text = c.maybe(.text)
            at = c.maybe(.at)
            by = c.maybe(.by)
            aside = c.flag(.aside)
            deleted = c.flag(.deleted)
            seq = c.maybe(.seq, as: Int.self).flatMap { $0 >= 0 ? $0 : nil }
            turnStartedAt = seq == nil ? nil : c.maybe(.turnStartedAt, as: String.self).flatMap { $0.isEmpty ? nil : $0 }
            clientKeys = ([c.maybe(.clientKey)].compactMap { $0 } + (c.maybe(.clientKeys) ?? [])).filter { !$0.isEmpty }
            scheduledAt = c.maybe(.botSchedule, as: Schedule.self).flatMap { $0.scheduleId.isEmpty ? nil : $0.at }
            cut = c.maybe(.notice, as: Kind.self)?.kind == "context.cut" ? c.maybe(.notice) : nil
        }

        init?(line: some StringProtocol) {
            guard line.hasPrefix("\u{1e}"), let mark = try? JSONDecoder().decode(Mark.self, from: Data(line.dropFirst().utf8)) else { return nil }
            self = mark
        }
    }

    private static let resumed = "〔系统〕继续（从中断处）"

    /// 按 `\n` 切，不看字素：`\r\n` 在 Swift 里是一个字符。
    static func lines(_ text: String) -> [Substring] {
        text.utf8.split(separator: 0x0A, omittingEmptySubsequences: false).map { Substring($0) }
    }

    /// 被删掉的那几段不在结果里。
    static func parse(_ output: String) -> [Segment] { numbered(output).map(\.segment) }

    /// 每一段带上它在原文里是第几段。删掉的也占号，电脑说「第几段」按的就是这个数。
    static func numbered(_ output: String) -> [(index: Int, segment: Segment)] {
        let lines = lines(output)
        var segments: [Segment] = []
        var buffer: [Substring] = []
        var opened: Mark?
        var legacyNotes = Set<Int>()
        var inDiagnostic = false
        var index = 0

        func flush() {
            let raw = buffer.joined(separator: "\n")
            let text = raw.trimmed
            if !text.isEmpty {
                segments.append(Segment(kind: .agent, text: text, at: opened?.at, seq: opened?.seq, turnStartedAt: opened?.turnStartedAt, raw: opened == nil ? nil : raw))
            }
            buffer = []
            opened = nil
        }

        while index < lines.count {
            let line = lines[index]
            defer { index += 1 }
            let trimmed = line.trimmed
            // 失败诊断跟会话写在一起，不是谁说的话。
            if !inDiagnostic && trimmed == "> **执行诊断**" { flush(); inDiagnostic = true; continue }
            if inDiagnostic {
                if trimmed.isEmpty { inDiagnostic = false; continue }
                if !line.hasPrefix("\u{1e}") { continue }
                inDiagnostic = false
            }
            if opened == nil, let quote = legacySettlement(lines, index) {
                flush()
                legacyNotes.insert(segments.count)
                segments.append(Segment(kind: .system, text: quote.text, at: quote.at))
                index = quote.last
                continue
            }
            if let mark = Mark(line: line) {
                flush()
                switch mark.t {
                case "agentEnd":
                    if let last = segments.indices.last(where: { !legacyNotes.contains($0) }), segments[last].kind == .agent { segments[last].endedAt = mark.at }
                case "agent":
                    if !mark.deleted && mark.seq != nil { opened = mark }
                    else if mark.deleted { segments.append(Segment(kind: .agent, text: "", seq: -1)) }
                default:
                    let system = mark.t == "system"
                    segments.append(Segment(
                        kind: system ? .system : .user,
                        text: mark.text.flatMap { system && $0.isEmpty ? nil : $0 } ?? (system ? resumed : ""),
                        at: mark.at, seq: mark.deleted ? -1 : mark.seq, turnStartedAt: mark.turnStartedAt,
                        bySystem: !system && mark.by == "system" ? true : nil,
                        aside: system && mark.aside ? true : nil,
                        clientKeys: system || mark.clientKeys.isEmpty ? nil : mark.clientKeys,
                        scheduledAt: !system && mark.by == "system" ? mark.scheduledAt : nil,
                        cut: system ? mark.cut : nil
                    ))
                }
                continue
            }
            // 更早的行内标记，带记录号的现行正文里不会有。
            if opened == nil && trimmed == resumed { flush(); segments.append(Segment(kind: .system, text: resumed)); continue }
            if opened == nil, trimmed.hasPrefix("〔你 → @"), let close = trimmed.firstIndex(of: "〕") {
                flush()
                segments.append(Segment(kind: .user, text: String(trimmed[trimmed.index(after: close)...])))
                continue
            }
            buffer.append(line)
        }
        flush()
        return segments.enumerated().compactMap { $0.element.seq == -1 ? nil : ($0.offset, $0.element) }
    }

    /// 2026-08-31 之前，结算说明是直接写进正文的一段引用，紧贴在回合收口那一行前面。它是 Navi 说的，不是智能体说的。
    private static func legacySettlement(_ lines: [Substring], _ from: Int) -> (text: String, last: Int, at: String?)? {
        guard lines[from].trimmed.hasPrefix("> "), lines[from].trimmed.prefixMatch(
            of: /> (续聊回合(异常结束|被手动停止|分组被暂停|以提问结束)|分组被暂停,本回合被中止|本回合以提问暂停|回合正常结束,但 ?(本回合内没有收到|agent 未调用) ?complete_task)/
        ) != nil else { return nil }
        guard let end = lines[(from + 1)...].firstIndex(where: { $0.hasPrefix("\u{1e}") }),
              let close = Mark(line: lines[end]), close.t == "agentEnd", close.seq == nil,
              let at = close.at, !at.isEmpty, at < "2026-09-01T10:28:31.000Z" else { return nil }
        var last = end - 1
        while last > from && lines[last].trimmed.isEmpty { last -= 1 }
        let block = lines[from...last]
        let text = String(block.joined(separator: "\n").trimmed.dropFirst(2)).trimmed
        if askedQuestion(text) == nil && block.contains(where: { $0.trimmed.isEmpty }) { return nil }
        return (text, last, at)
    }

    /// 结算说明里问的那道题；不是提问那两种说明就是 nil。
    static func askedQuestion(_ note: String) -> String? {
        let said = (note.hasPrefix("〔系统〕") ? String(note.dropFirst(4)) : note).trimmed
        let paused = "本回合以提问暂停,等待答复:「", followUp = "续聊回合以提问结束,等待答复:「"
        if said.hasPrefix(paused) && said.hasSuffix("」") { return String(said.dropFirst(paused.count).dropLast()) }
        guard said.hasPrefix(followUp), said.hasSuffix("」)"), let tail = said.range(of: "」(任务状态仍为「", options: .backwards),
              !said[tail.upperBound...].dropLast(2).contains("」") else { return nil }
        return String(said[said.index(said.startIndex, offsetBy: followUp.count)..<tail.lowerBound])
    }
}

extension StringProtocol {
    var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
}
