import SwiftUI

/// 一条任务：记号、标题、名下几条子任务、多久前动过。第二行只在有话要说时才有。列表和「子任务」里是同一行。
struct TaskRow: View {
    @Environment(AppModel.self) private var app
    var desk: Desk
    var task: TaskItem
    var lineage: Lineage
    var now: Date
    /// 几个项目混在一起列的时候写上。
    var project: String?

    var body: some View {
        let line = task.statusLine(workers: lineage.workers(of: task)), tally = lineage.tally(of: task)
        let second = (project.map { [StatusWord(text: $0)] } ?? []) + line.brief + (task.mode == .single ? [] : [StatusWord(text: task.mode == .team ? "团队" : "讨论")])
        Button { app.path.append(.task(task.id)) } label: {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                StatusDot(mark: line.mark).offset(y: -2)
                VStack(alignment: .leading, spacing: 3) {
                    Text(task.displayTitle).font(.callout.weight(.medium)).foregroundStyle(task.archived ? Theme.muted : Theme.ink).lineLimit(2)
                    if !second.isEmpty { StatusWords(words: second).font(.footnote).lineLimit(2) }
                }
                Spacer(minLength: 0)
                if let tally { SubtaskCount(tally: tally).font(.caption) }
                Text(Instant.ago(task.updatedAt, now: now)).font(.caption).foregroundStyle(Theme.faint)
            }
            .padding(.vertical, 11)
            .contentShape(.rect)
        }
        .accessibilityLabel("打开任务：\(task.displayTitle)")
        .accessibilityValue(([project].compactMap { $0 } + line.words.map(\.text) + [tally?.spoken].compactMap { $0 }).joined(separator: "，"))
        .plainRow()
        .swipeActions(allowsFullSwipe: false) {
            if task.archived {
                Button("取消归档") { Task { app.notice = await TaskMoves.unarchive(task, desk) } }.tint(Theme.muted)
            } else if task.status.canArchive {
                Button("归档") { Task { app.notice = await TaskMoves.archive(task, desk).notice } }.tint(Theme.muted)
            }
        }
    }
}

/// 子任务的图标和条数。颜色只上图标，说名下最该被看见的那一条，和 `StatusDot` 同一套读法：在动的会跳；都收了尾是淡灰细线。
struct SubtaskCount: View {
    var tally: Lineage.Tally

    private var color: Color {
        switch tally.signal?.tone {
        case .busy: Theme.run
        case .ask: Theme.warn
        case .bad: Theme.danger
        case .open: Theme.unaccepted
        case nil: Theme.faint
        }
    }

    var body: some View {
        HStack(spacing: 3) {
            Image(systemName: "list.bullet.indent").fontWeight(tally.signal == nil ? .regular : .bold).foregroundStyle(color)
                .beating(tally.signal?.tone == .busy)
            Text("\(tally.count)").monospacedDigit().foregroundStyle(Theme.muted)
        }
        .fixedSize()
        .accessibilityElement()
        .accessibilityLabel(tally.spoken)
    }
}
