import SwiftUI

/// 智能体停下来问的那几件事。建议是填进框里的，点了不会直接发。
struct QuestionCard: View {
    @Environment(AppModel.self) private var app
    var task: TaskItem
    var model: TaskModel
    var typing: FocusState<Bool>.Binding
    @State private var sending = false

    /// 又问了一次就是另一份草稿。
    private func key(_ index: Int) -> String { Answer.draftKey(task, index) }
    private func text(_ index: Int) -> Binding<String> { Binding { desk.drafts[key(index)] } set: { desk.drafts[key(index)] = $0 } }

    private var desk: Desk { model.desk }
    /// 几道题共一份附件。
    private var tray: Tray { desk.drafts.tray(key(0)) }
    private var many: Bool { !task.questionItems.isEmpty }
    private var keys: [String] { many ? task.questionItems.indices.map(key) : [key(0)] }
    private var answers: [String] { keys.map { desk.drafts[$0] } }
    private var hasAnswer: Bool { answers.contains { !$0.trimmed.isEmpty } }
    private var waiting: Bool { model.hasAnswered(task) }
    private var locked: Bool { task.answerWait != .ready || sending || waiting }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            MarkdownView(blocks: Markdown.parse(task.question ?? ""))
            if many {
                ForEach(Array(task.questionItems.enumerated()), id: \.offset) { index, item in
                    Rectangle().fill(Theme.line).frame(height: 1)
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text("\(index + 1)").font(.callout).monospacedDigit().foregroundStyle(Theme.muted)
                        MarkdownView(blocks: Markdown.parse(item.question))
                    }
                    editor(text(index), options: item.options ?? [], label: "问题 \(index + 1) 的答复")
                }
            } else { editor(text(0), options: task.questionOptions, label: "问题答复") }
            if task.answerWait == .archived { Text("已归档，取消归档后再答").font(.footnote).foregroundStyle(Theme.muted) }
            else {
                TrayStrip(tray: tray, desk: desk).disabled(locked)
                HStack {
                    AttachButton(tray: tray, desk: desk).padding(.leading, -8).disabled(locked)
                    if task.answerWait == .settling { Text("提问那一轮还没结束，稍等再答").font(.footnote).foregroundStyle(Theme.muted) }
                    Spacer()
                    Button(waiting ? "已发送" : sending ? "发送中…" : "发送答复", action: send)
                        .buttonStyle(SolidButton(wide: false)).disabled(locked || !hasAnswer || !tray.settled)
                }
            }
        }
        .padding(14)
        .background(Theme.panel, in: .rect(cornerRadius: 16))
        .accessibilityElement(children: .contain)
    }

    @ViewBuilder private func editor(_ text: Binding<String>, options: [String], label: String) -> some View {
        VStack(spacing: 6) {
            ForEach(Array(options.enumerated()), id: \.offset) { _, option in
                let picked = Answer.picked(option, in: text.wrappedValue)
                Button { text.wrappedValue = Answer.toggle(option, in: text.wrappedValue) } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(option).font(.subheadline).multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading)
                        if picked { Image(systemName: "checkmark").font(.footnote.weight(.semibold)) }
                    }
                    .padding(.horizontal, 12).padding(.vertical, 11)
                    .background(picked ? Theme.selected : Theme.raised, in: .rect(cornerRadius: 10))
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(picked ? .isSelected : [])
                .accessibilityHint("填进答复框，不会马上发送")
            }
            if task.answerWait != .archived {
                TextField(options.isEmpty ? "写下答复" : "选一条，或者写你自己的", text: text, axis: .vertical)
                    .lineLimit(2...7).font(.callout)
                    .focused(typing)
                    .padding(12).background(Theme.raised, in: .rect(cornerRadius: 10))
                    .accessibilityLabel(label)
            }
        }
        .disabled(locked)
        .opacity(locked && task.answerWait != .archived ? 0.55 : 1)
    }

    private func send() {
        let answer = Answer(task, answers, attachments: tray.paths), keys = keys, tray = tray
        sending = true
        typing.wrappedValue = false
        Task {
            if let notice = await model.answer(answer) { app.notice = notice }
            else { keys.forEach { desk.drafts[$0] = "" }; Tray.release(tray.take()) }
            sending = false
        }
    }
}
