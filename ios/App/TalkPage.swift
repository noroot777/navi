import SwiftUI

/// 会话那一整块：任务页和 Bot 的对话共用。打开停在哪儿、往上翻、选字、看步骤都在这里，两边各添各的头尾。
struct TalkPage<Top: View, Bottom: View, Blank: View>: View {
    var task: TaskItem
    var model: TaskModel
    var ground: FoldGround
    var answering: FocusState<Bool>.Binding
    var toEnd: () -> Void
    @ViewBuilder var top: (@escaping (String) -> Void) -> Top
    @ViewBuilder var bottom: Bottom
    /// 一句话都还没有的时候。
    @ViewBuilder var blank: Blank
    @State private var selecting: Selecting?
    @State private var inspecting: StepPick?
    @State private var away = false
    @Environment(\.mentions) private var mentions

    private struct Selecting: Identifiable { var text: String; var id: String { text } }
    private var desk: Desk { model.desk }

    private func select(_ text: String) { selecting = Selecting(text: mentions?.spoken(text) ?? text) }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                top(select)
                Talk(stretches: model.stretches, desk: desk, live: task.isLive, steps: model.steps, select: select) { inspecting = $0 }
                if let echo = model.echo { UserLine(said: echo.said, desk: desk, select: select).opacity(0.6) }
                if task.isLive, let thinking = model.thinking { ThinkingLine(text: thinking) }
                if let problem = model.problem { Problem(text: problem).padding(.top, 20) }
                else if !model.loaded, desk.trouble == nil { ProgressView().frame(maxWidth: .infinity).padding(.top, 32) }
                else if model.loaded, model.lines.isEmpty, model.echo == nil, model.thinking == nil, task.question == nil { blank }
                if let result = model.commandResult {
                    MarkdownView(blocks: result).padding(14).background(Theme.panel, in: .rect(cornerRadius: 14)).padding(.top, 20).accessibilityLabel("命令结果")
                }
                if task.question != nil { QuestionCard(task: task, model: model, typing: answering).padding(.top, 20) }
                bottom
            }
            .padding(16)
            .foldPage(ground)
        }
        .holdsFolds(ground)
        .previewsAttachments()
        .scrollDismissesKeyboard(.interactively)
        .refreshable { await model.refresh() }
        .onScrollGeometryChange(for: Bool.self) { $0.contentSize.height - $0.visibleRect.maxY > 600 } action: { away = $1 }
        .overlay(alignment: .bottomTrailing) {
            if away {
                Button("回到最新", systemImage: "arrow.down", action: toEnd)
                    .labelStyle(.iconOnly)
                    .frame(width: 40, height: 40)
                    .background(Theme.panel, in: .circle)
                    .shadow(color: .black.opacity(0.15), radius: 6, y: 2)
                    .padding(14)
            }
        }
        .sheet(item: $selecting) { SelectTextView(text: $0.text) }
        .sheet(item: $inspecting) { pick in StepSheet(pick: pick) { [api = desk.api, id = model.id] in try await api.step(id, pick.key, pick.row) } }
    }
}
