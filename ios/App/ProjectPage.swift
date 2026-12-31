import SwiftUI

/// 新建任务里「项目」那一行。
struct ProjectChoice: View {
    var desk: Desk
    var project: Project?

    var body: some View {
        LabeledContent("项目") {
            HStack(spacing: 8) {
                if let project { ProjectAvatarView(project: project, desk: desk, size: 22) }
                Text(project?.name ?? "选一个").lineLimit(1)
            }
        }
    }
}

/// 给新任务选项目。先后和收起的那一组跟抽屉里一样，不说各自有什么事：这会儿只是在挑放哪儿。
struct ProjectPage: View {
    var desk: Desk
    @Binding var picked: String?
    @Environment(\.dismiss) private var dismiss
    @State private var open = false

    var body: some View {
        let board = ProjectBoard(desk.projects, desk.tasks, keeping: picked)
        List {
            Section { ForEach(board.loose, content: row) }
            if !board.quiet.isEmpty {
                Section {
                    QuietFold(desk: desk, projects: board.quiet, open: $open).listRowInsets(EdgeInsets(top: 0, leading: 8, bottom: 0, trailing: 8))
                    if open { ForEach(board.quiet, content: row) }
                }
                .listRowBackground(Theme.panel)
            }
        }
        .paper()
        .navigationTitle("项目")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func row(_ project: Project) -> some View {
        Button { picked = project.id; dismiss() } label: {
            HStack(spacing: 12) {
                ProjectAvatarView(project: project, desk: desk, size: 30)
                Text(project.name).foregroundStyle(Theme.ink)
                Spacer()
                if project.id == picked { Image(systemName: "checkmark").fontWeight(.semibold).foregroundStyle(Theme.ink) }
            }
            .contentShape(.rect)
        }
        .accessibilityAddTraits(project.id == picked ? .isSelected : [])
        .listRowBackground(Theme.panel)
    }
}
