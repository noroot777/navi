import SwiftUI

/// 一条任务派出去的那几条。
struct SubtasksView: View {
    @Environment(AppModel.self) private var app
    var desk: Desk
    var id: String
    @State private var machines = false

    var body: some View {
        TimelineView(.everyMinute) { clock in
            let lineage = Lineage(desk.tasks), rows = lineage.dispatched(by: id)
            List(rows) { TaskRow(desk: desk, task: $0, lineage: lineage, now: clock.date) }
                .listStyle(.plain)
                .paper()
                .environment(\.defaultMinListRowHeight, 0)
                .refreshable { await app.connection?.refresh() }
                .overlay { if rows.isEmpty { Text("没有子任务").font(.subheadline).foregroundStyle(Theme.muted) } }
        }
        .safeAreaInset(edge: .top, spacing: 0) { if let connection = app.connection { LinkBanner(connection: connection, desk: desk) { machines = true } } }
        .sheet(isPresented: $machines) { if let connection = app.connection { MachineSheet(connection: connection) } }
        .navigationTitle("子任务")
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// 任务页上去子任务的入口：图标和条数同列表里那一行。没有子任务就不出现。
struct SubtasksLink: View {
    @Environment(AppModel.self) private var app
    var desk: Desk
    var task: TaskItem

    var body: some View {
        if let tally = Lineage(desk.tasks).tally(of: task) {
            Button { app.path.append(.subtasks(task.id)) } label: {
                SubtaskCount(tally: tally).font(.subheadline).frame(minWidth: 44, minHeight: 44).contentShape(.rect)
            }
        }
    }
}

/// 去派它的那条任务。就是从那条点进来的，按返回就到，不摆。
struct ParentLink: View {
    @Environment(AppModel.self) private var app
    var desk: Desk
    var task: TaskItem

    var body: some View {
        if let parent = Lineage(desk.tasks).parent(of: task), !app.path.prefix(while: { $0 != .task(task.id) }).contains(.task(parent.id)) {
            Button { app.path.append(.task(parent.id)) } label: {
                HStack(spacing: 4) {
                    Image(systemName: "arrow.turn.left.up").imageScale(.small)
                    Text(parent.displayTitle).lineLimit(1)
                }
                .font(.footnote).foregroundStyle(Theme.muted)
                // 字小，点得到的范围往四周放大一圈，不占版面。
                .padding(.vertical, 12).contentShape(.rect).padding(.vertical, -12)
            }
            .accessibilityLabel("父任务：\(parent.displayTitle)")
        }
    }
}
