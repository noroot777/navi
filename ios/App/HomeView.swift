import SwiftUI

/// 连上以后的首页：任务列表；经 Hub 又还没定下是哪台电脑时，先把那件事办了。
struct HomeView: View {
    @Environment(AppModel.self) private var model
    var connection: Connection

    var body: some View {
        if let desk = connection.desk {
            TaskListView(connection: connection, desk: desk).id(ObjectIdentifier(desk))
        } else {
            Group {
                if let problem = connection.problem {
                    LinkWait(text: problem) { Button("重新连接") { model.path.append(.connect) }.buttonStyle(.primary) }
                } else if connection.choosing != nil {
                    MachineGate(connection: connection)
                } else {
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .background(Theme.background)
            .toolbar {
                Button("设置", systemImage: "gearshape") { model.path.append(.settings) }
            }
        }
    }
}

struct TaskListView: View {
    @Environment(AppModel.self) private var model
    var connection: Connection
    var desk: Desk

    private enum Sheet: Identifiable {
        case newTask, newProject, machines
        var id: Self { self }
    }
    private struct Created { var id: String; var problem: Notice? }

    @State private var drawer = false
    @State private var byBatch = false
    @State private var archivedOpen = false
    /// 手动展开过「超过一天没动」的那几节。
    @State private var opened: Set<String> = []
    @State private var sheet: Sheet?
    @State private var created: Created?

    var body: some View {
        content
            .background(Theme.background)
            .overlay(alignment: .bottomTrailing) { if !desk.projects.isEmpty { newTask } }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { bar }
            .toolbar(drawer ? .hidden : .visible, for: .navigationBar)
            .overlay { ProjectDrawer(connection: connection, desk: desk, open: $drawer) { sheet = .newProject } }
            .sheet(item: $sheet, onDismiss: openCreated) { sheet in
                switch sheet {
                case .newTask: NewTaskView(desk: desk) { created = Created(id: $0, problem: $1) }
                case .newProject: NewProjectView(desk: desk)
                case .machines: MachineSheet(connection: connection)
                }
            }
    }

    @ToolbarContentBuilder private var bar: some ToolbarContent {
        ToolbarItem(placement: .topBarLeading) {
            Button("打开项目菜单", systemImage: "line.3.horizontal") { withAnimation(ProjectDrawer.motion) { drawer = true } }
        }
        ToolbarItem(placement: .principal) {
            VStack(spacing: 0) {
                HStack(spacing: 7) {
                    if let project = desk.project { ProjectAvatarView(project: project, desk: desk, size: 22) }
                    Text(desk.project?.name ?? "Navi").font(.headline).lineLimit(1).accessibilityAddTraits(.isHeader)
                }
                if let name = connection.spokenName {
                    Button { sheet = .machines } label: {
                        HStack(spacing: 3) {
                            Text(name).lineLimit(1)
                            Image(systemName: "chevron.down").imageScale(.small)
                        }
                        .font(.caption).foregroundStyle(Theme.muted)
                    }
                    .accessibilityLabel("当前电脑：\(name)，换一台")
                }
            }
        }
        if !desk.projects.isEmpty {
            ToolbarItemGroup(placement: .topBarTrailing) {
                if byBatch { Button("管理分组", systemImage: "slider.horizontal.3") { model.path.append(.batches) } }
                Button("按分组看", systemImage: byBatch ? "square.stack.fill" : "square.stack") { byBatch.toggle() }
                    .accessibilityAddTraits(byBatch ? .isSelected : [])
            }
        }
    }

    @ViewBuilder private var content: some View {
        if desk.loaded {
            // 「几分钟前」和「超过一天」跟着时间走。
            TimelineView(.everyMinute) { clock in list(TaskTree(desk.tasks, project: desk.projectId, now: clock.date), now: clock.date) }
        } else if desk.trouble == nil {
            ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            FirstPullWait(connection: connection, desk: desk) { sheet = .machines }
        }
    }

    private func list(_ tree: TaskTree, now: Date) -> some View {
        let sections = byBatch ? tree.byBatch(desk.batches.filter { $0.projectId == desk.projectId && $0.ownerTaskId == nil }) : tree.byRecency
        let archived = byBatch ? [] : tree.archived
        return List {
            ForEach(sections) { section in
                Section {
                    let open = opened.contains(section.id)
                    ForEach(section.shown(open: open)) { TaskRow(desk: desk, task: $0, lineage: tree.lineage, now: now) }
                    if !section.hidden.isEmpty {
                        fold(open ? "收起超过一天没动的" : "另外 \(section.hidden.count) 条超过一天没动", open: open) { toggle(section.id) }
                    }
                } header: {
                    // 没有置顶的就只有一段，不用报名字。
                    if section.kind != .rest || sections.count > 1 { SectionHead(desk: desk, section: section) }
                }
            }
            if !archived.isEmpty {
                fold("已归档 \(archived.count)", open: archivedOpen) { archivedOpen.toggle() }
                if archivedOpen { ForEach(archived) { TaskRow(desk: desk, task: $0, lineage: tree.lineage, now: now) } }
            }
        }
        .listStyle(.plain)
        .id(byBatch)
        .paper()
        .environment(\.defaultMinListRowHeight, 0)
        .contentMargins(.bottom, 88, for: .scrollContent)
        .refreshable { await connection.refresh() }
        .safeAreaInset(edge: .top, spacing: 0) { LinkBanner(connection: connection, desk: desk) { sheet = .machines } }
        .overlay { if sections.isEmpty && archived.isEmpty { empty } }
    }

    private func toggle(_ id: String) {
        if opened.remove(id) == nil { opened.insert(id) }
    }

    private func fold(_ label: String, open: Bool, _ toggle: @escaping () -> Void) -> some View {
        Button { withAnimation { toggle() } } label: {
            HStack(spacing: 5) {
                Text(label).font(.subheadline)
                Image(systemName: open ? "chevron.up" : "chevron.down").font(.caption2)
            }
            .foregroundStyle(Theme.muted)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .padding(.leading, 20)
        }
        .plainRow()
    }

    @ViewBuilder private var empty: some View {
        VStack(spacing: 16) {
            Text(desk.projects.isEmpty ? "还没有项目" : byBatch ? "还没有分组" : "这个项目还没有任务").font(.subheadline).foregroundStyle(Theme.muted)
            if desk.projects.isEmpty {
                Button("新建项目") { sheet = .newProject }.buttonStyle(SolidButton(wide: false))
            } else if byBatch {
                Button("新建分组") { model.path.append(.batches) }.buttonStyle(SolidButton(wide: false))
            }
        }
    }

    private var newTask: some View {
        Button { sheet = .newTask } label: {
            Image(systemName: "plus").font(.title2.weight(.medium)).foregroundStyle(Theme.onInk)
                .frame(width: 56, height: 56).background(Theme.ink, in: .circle)
                .shadow(color: .black.opacity(0.18), radius: 10, y: 3)
        }
        .accessibilityLabel("新建任务")
        .padding(20)
    }

    private func openCreated() {
        guard let created else { return }
        self.created = nil
        model.path.append(.task(created.id))
        model.notice = created.problem
    }
}

extension View {
    /// 列表里不带分隔线和底色的一行。
    func plainRow() -> some View {
        listRowSeparator(.hidden).listRowBackground(Color.clear).listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
    }
}

private struct SectionHead: View {
    @Environment(AppModel.self) private var model
    var desk: Desk
    var section: TaskTree.Section

    var body: some View {
        HStack {
            Text(section.title).font(.footnote.weight(.semibold)).foregroundStyle(Theme.muted).lineLimit(1)
            Spacer()
            if case .batch(let batch) = section.kind { BatchButtons(desk: desk, batch: batch, members: section.members) }
        }
        .frame(minHeight: 40)
        .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
        .background(Theme.background)
    }
}
