import SwiftUI

/// 会话的一行。
struct ConversationLineView: View {
    var line: ConversationLine
    var desk: Desk
    /// 任务还在跑：没收口的那一段，用时跟着走。
    var live: Bool
    /// 系统记录点开没有。整段会被收走再画，记在外面。
    @Binding var open: Bool
    var select: (String) -> Void

    var body: some View {
        switch line.content {
        case .head(let speaker, let start, let end): AgentHead(speaker: speaker, start: start, end: end, live: live).padding(.top, 20).padding(.bottom, 6)
        case .block(let block, let source):
            BlockView(block: block)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.bottom, 14)
                .contentShape(.rect)
                .onLongPressGesture { select(source) }
                .accessibilityAction(named: "选择文字") { select(source) }
        case .user(let said, let at): UserLine(said: said, desk: desk, at: at, select: select)
        case .notes(let notes): NotesLine(notes: notes, open: $open).padding(.top, 14).padding(.bottom, 4)
        }
    }
}

private struct AgentHead: View {
    var speaker: String
    var start: Date?
    var end: Date?
    var live: Bool

    var body: some View {
        if let start, end == nil, live {
            TimelineView(.periodic(from: .now, by: 1)) { clock in words(start, clock.date) }
        } else { words(start, end) }
    }

    private func words(_ start: Date?, _ end: Date?) -> some View {
        let parts = [speaker, start.map { Instant.short($0) }, start.flatMap { from in end.map { Instant.duration($0.timeIntervalSince(from)) } }]
        return Text(parts.compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")).font(.caption).monospacedDigit().foregroundStyle(Theme.faint)
    }
}

struct UserLine: View {
    var said: UserText
    var desk: Desk
    var at: Date?
    var select: (String) -> Void

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            if !said.text.isEmpty {
                Text(said.text).font(.callout).lineSpacing(4)
                    .padding(.horizontal, 14).padding(.vertical, 10)
                    .background(Theme.raised, in: .rect(cornerRadius: 16))
                    .contentShape(.rect)
                    .onLongPressGesture { select(said.text) }
                    .accessibilityAction(named: "选择文字") { select(said.text) }
            }
            if !said.attachments.isEmpty { MessageAttachments(paths: said.attachments, desk: desk) }
            if let at { Text(Instant.short(at)).font(.caption).foregroundStyle(Theme.faint) }
        }
        .padding(.leading, 40)
        .frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.top, 20)
    }
}

/// 系统说的话：一行小灰字。连着好几条时只露最新一条，点开看全部。
private struct NotesLine: View {
    var notes: [ConversationRow.Note]
    @Binding var open: Bool

    private func words(_ note: ConversationRow.Note) -> String { note.at.map { "\(note.text) · \(Instant.short($0))" } ?? note.text }
    private var folds: Bool { notes.count > 1 || (notes.last?.text.count ?? 0) > 60 }

    var body: some View {
        Fold(open: $open) { toggle in
            Button(action: toggle) {
                VStack(alignment: .leading, spacing: 6) {
                    if open { ForEach(Array(notes.enumerated()), id: \.offset) { Text(words($0.element)) } }
                    else if let last = notes.last { Text(words(last) + (notes.count > 1 ? " · 还有 \(notes.count - 1) 条" : "")).lineLimit(2) }
                }
                .font(.caption).foregroundStyle(Theme.faint).multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .allowsHitTesting(folds)
            .accessibilityValue(!folds ? "" : open ? "已展开" : "已收起")
            .accessibilityRemoveTraits(folds ? [] : .isButton)
        }
    }
}

/// 整段原文，用系统自己的选字手柄。
struct SelectTextView: View {
    var text: String
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Page(text: text)
                .ignoresSafeArea(edges: .bottom)
                .background(Theme.background)
                .navigationTitle("选择文字")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
                    ToolbarItem(placement: .primaryAction) { Button("全部拷贝") { UIPasteboard.general.string = text; dismiss() } }
                }
        }
    }

    private struct Page: UIViewRepresentable {
        var text: String
        func makeUIView(context: Context) -> UITextView {
            let view = UITextView()
            view.isEditable = false
            view.backgroundColor = .clear
            view.textColor = UIColor(Theme.ink)
            view.font = .preferredFont(forTextStyle: .callout)
            view.adjustsFontForContentSizeCategory = true
            view.textContainerInset = UIEdgeInsets(top: 12, left: 12, bottom: 40, right: 12)
            view.alwaysBounceVertical = true
            return view
        }
        func updateUIView(_ view: UITextView, context: Context) { if view.text != text { view.text = text } }
    }
}
