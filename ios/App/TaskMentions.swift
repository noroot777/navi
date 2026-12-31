import SwiftUI

extension EnvironmentValues {
    /// 话里提到的任务到哪儿去认。只有 Bot 的对话给，别处照原样写。
    @Entry var mentions: Desk?
    /// 正在跟谁说话：它说的那几段抬头画它自己。
    @Entry var talkingTo: Bot?
}

extension Desk {
    /// 句子里提到的任务换成它的标题；还在问的先占着位置，没了的不能点。
    func named(_ text: AttributedString) -> AttributedString {
        guard text.runs.contains(where: { TaskRef.id($0.link) != nil }) else { return text }
        return text.runs.reduce(into: AttributedString()) { out, run in
            var piece = AttributedString(text[run.range])
            if let id = TaskRef.id(run.link) {
                var marks = run.attributes
                let title: String
                switch mention(id) {
                case .task(let task): title = task.displayTitle
                case .asking: title = "…"
                case .gone:
                    title = Self.goneTask
                    marks.link = nil
                    marks.underlineStyle = nil
                    marks.foregroundColor = Theme.faint
                }
                piece = AttributedString(title, attributes: marks)
            }
            out += piece
        }
    }

    func spoken(_ text: String) -> String {
        TaskRef.spoken(text) { if case .task(let task) = mention($0) { task.displayTitle } else { nil } }
    }

    static let goneTask = "任务不在了或看不到"
}

/// 正文里的一段字。
struct Prose: View {
    var text: AttributedString
    @Environment(\.mentions) private var mentions

    init(_ text: AttributedString) { self.text = text }

    var body: some View { Text(mentions?.named(text) ?? text) }
}

/// 单独成段的一条任务：项目头像、标题、项目名，右边是它此刻的记号。
struct TaskCard: View {
    @Environment(AppModel.self) private var app
    @Environment(\.mentions) private var desk
    var id: String

    var body: some View {
        if let desk {
            switch desk.mention(id) {
            case .task(let task): card(task, desk)
            case .asking: blank("…")
            case .gone: blank(Desk.goneTask)
            }
        } else { blank("[[task:\(id)]]") }
    }

    private func blank(_ text: String) -> some View {
        Text(text).font(.subheadline).foregroundStyle(Theme.faint).plate()
    }

    private func card(_ task: TaskItem, _ desk: Desk) -> some View {
        let project = desk.projects.first { $0.id == task.projectId }
        let line = task.statusLine(workers: task.isTeamLead ? desk.tasks.filter { $0.parentId == task.id } : [])
        return Button { app.path.append(.task(id)) } label: {
            HStack(spacing: 10) {
                if let project { ProjectAvatarView(project: project, desk: desk, size: 26) }
                VStack(alignment: .leading, spacing: 2) {
                    Text(task.displayTitle).font(.subheadline.weight(.medium)).foregroundStyle(Theme.ink).lineLimit(2).multilineTextAlignment(.leading)
                    if let project { Text(project.name).font(.caption).foregroundStyle(Theme.faint).lineLimit(1) }
                }
                Spacer(minLength: 0)
                StatusDot(mark: line.mark)
            }
            .plate()
        }
        .buttonStyle(.plain)
        .accessibilityLabel("打开任务：\(task.displayTitle)")
        .accessibilityValue(([project?.name].compactMap { $0 } + line.words.map(\.text)).joined(separator: "，"))
    }
}

private extension View {
    func plate() -> some View {
        padding(.horizontal, 12).padding(.vertical, 8)
            .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
            .background(Theme.raised, in: .rect(cornerRadius: 12))
            .contentShape(.rect(cornerRadius: 12))
    }
}

/// Bot 对话里不是人说的那几样：为什么这会儿开了口，和上下文在哪儿切了一刀。
struct BotInputLine: View {
    var input: BotInput

    var body: some View {
        switch input {
        case .cut(let label):
            HStack(spacing: 10) {
                Rectangle().fill(Theme.line).frame(height: 1)
                Text(label).font(.caption).foregroundStyle(Theme.faint).multilineTextAlignment(.center).layoutPriority(1)
                Rectangle().fill(Theme.line).frame(height: 1)
            }
            .padding(.top, 20).padding(.bottom, 6)
            .accessibilityElement(children: .combine)
        case .errand(let text, let at):
            cause("clock", text, at).accessibilityElement(children: .ignore).accessibilityLabel((["定时"] + [at.map { Instant.short($0) }, text].compactMap { $0 }).joined(separator: "，"))
        case .wake(let reports, let at):
            VStack(alignment: .leading, spacing: 8) {
                cause("arrow.turn.down.right", BotInput.wakeLine, at).accessibilityElement(children: .combine)
                ForEach(Array(reports.enumerated()), id: \.offset) { _, report in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(report.kind).font(.caption.weight(.medium)).foregroundStyle(Theme.muted)
                        TaskCard(id: report.task)
                    }
                }
            }
        }
    }

    private func cause(_ icon: String, _ text: String, _ at: Date?) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: icon).imageScale(.small).accessibilityHidden(true)
            Text(text).frame(maxWidth: .infinity, alignment: .leading)
            if let at { Text(Instant.short(at)).foregroundStyle(Theme.faint).monospacedDigit() }
        }
        .font(.caption).foregroundStyle(Theme.muted)
        .padding(.top, 20)
    }
}
