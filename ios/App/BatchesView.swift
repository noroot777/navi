import SwiftUI

/// 整组的运行、暂停。等着回音的写「正在……」，电脑确认了才变；运行没回音，暂停照样点得动。
struct BatchButtons: View {
    @Environment(AppModel.self) private var app
    var desk: Desk
    var batch: Batch
    var members: [TaskItem]

    var body: some View {
        let can = batch.actions(members)
        let running = desk.isMoving(.run, batch.id), pausing = desk.isMoving(.pause, batch.id)
        HStack(spacing: 4) {
            if can.canPause { button(pausing ? "正在暂停" : "暂停", "pause.fill") { await desk.pause(batch: batch.id).notice("没能暂停「\(batch.name)」") }.disabled(pausing) }
            if can.canRun { button(running ? "正在启动" : batch.paused ? "继续" : "运行", "play.fill") { await desk.run(batch: batch.id).notice("没能运行「\(batch.name)」") }.disabled(running || pausing) }
        }
    }

    private func button(_ label: String, _ icon: String, _ work: @escaping () async -> Notice?) -> some View {
        Button {
            Task { if let missed = await work() { app.notice = missed } }
        } label: { Label(label, systemImage: icon).font(.footnote.weight(.medium)).imageScale(.small).foregroundStyle(Theme.ink).padding(.horizontal, 10).frame(minHeight: 40).contentShape(.rect) }
        .buttonStyle(.borderless)
        .accessibilityLabel("\(label)分组：\(batch.name)")
    }
}

/// 管理分组：改名、并行还是串行、整组运行和暂停、删除。
struct BatchesView: View {
    @Environment(AppModel.self) private var app
    var desk: Desk
    @State private var name = ""
    @State private var busy = false
    @State private var deleting: Batch?

    private var batches: [Batch] { desk.batches.filter { $0.projectId == desk.projectId && $0.ownerTaskId == nil }.sorted { $0.createdAt < $1.createdAt } }
    private func members(_ batch: Batch) -> [TaskItem] { desk.tasks.filter { $0.groupId == batch.id && !$0.archived } }

    var body: some View {
        List {
            ForEach(batches) { batch in
                Section { BatchRow(desk: desk, batch: batch, members: members(batch)) { deleting = batch } }.listRowBackground(Theme.panel)
            }
            Section {
                HStack {
                    TextField("新建分组", text: $name).submitLabel(.done).onSubmit(create)
                    if !name.trimmed.isEmpty { Button("新建", action: create).fontWeight(.semibold).buttonStyle(.borderless).disabled(busy) }
                }
                .listRowBackground(Theme.panel)
            }
        }
        .listSectionSpacing(12)
        .paper()
        .scrollDismissesKeyboard(.interactively)
        .navigationTitle("分组")
        .navigationBarTitleDisplayMode(.inline)
        .alert("删除分组？", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }), presenting: deleting) { batch in
            Button("删除", role: .destructive) { delete(batch) }
            Button("取消", role: .cancel) {}
        } message: { batch in
            let count = members(batch).count
            Text(count == 0 ? "「\(batch.name)」里没有任务。" : "「\(batch.name)」里的 \(count) 个任务都留着，只是不再归在一组。")
        }
    }

    private func create() {
        guard let projectId = desk.projectId, !name.trimmed.isEmpty, !busy else { return }
        let written = name
        busy = true
        Task {
            do {
                desk.add(try await desk.api.createBatch(name: written.trimmed, projectId: projectId))
                if name == written { name = "" }
            }
            catch { app.notice = Notice("没建成", error) }
            busy = false
        }
    }

    private func delete(_ batch: Batch) {
        Task { if let missed = await desk.delete(batch: batch.id).notice("没删掉") { app.notice = missed } }
    }
}

private struct BatchRow: View {
    @Environment(AppModel.self) private var app
    var desk: Desk
    var batch: Batch
    var members: [TaskItem]
    var delete: () -> Void
    @State private var name = ""
    @FocusState private var naming: Bool

    /// 上一笔没回音，设置先锁着；暂停不锁。
    private var saving: Bool { desk.isMoving(.set, batch.id) || desk.isMoving(.delete, batch.id) }

    var body: some View {
        VStack(spacing: 10) {
            HStack {
                TextField("分组名", text: $name).font(.callout.weight(.semibold)).focused($naming).submitLabel(.done).disabled(saving)
                Text(desk.isMoving(.delete, batch.id) ? "正在删除…" : saving ? "保存中…" : "\(members.count) 个任务").font(.footnote).foregroundStyle(Theme.muted)
                Button("删除分组：\(batch.name)", systemImage: "trash", action: delete).labelStyle(.iconOnly).font(.subheadline).foregroundStyle(Theme.muted).frame(width: 36, height: 40).disabled(saving)
            }
            HStack {
                Picker("运行方式", selection: Binding { batch.mode } set: { save(mode: $0) }) { ForEach([BatchMode.parallel, .serial], id: \.self) { Text($0.label).tag($0) } }
                    .pickerStyle(.segmented).frame(width: 132).disabled(saving)
                Spacer()
                BatchButtons(desk: desk, batch: batch, members: members)
            }
        }
        .buttonStyle(.borderless)
        .onAppear { name = batch.name }
        .onChange(of: batch.name) { if !naming { name = batch.name } }
        .onChange(of: naming) { if !naming { rename() } }
        .onDisappear { rename() }
    }

    private func rename() {
        if name.trimmed.isEmpty { name = batch.name } else { save() }
    }

    /// 名字改到一半就点了运行方式：一起存。
    private func save(mode: BatchMode? = nil) {
        let typed = name.trimmed
        let renamed = typed.isEmpty || typed == batch.name ? nil : typed, mode = mode == batch.mode ? nil : mode
        guard !saving, renamed != nil || mode != nil else { return }
        Task {
            if let missed = await desk.patch(batch: batch.id, name: renamed, mode: mode).notice("分组没改成") { app.notice = missed }
            if !naming { name = desk.batches.first { $0.id == batch.id }?.name ?? name }
        }
    }
}
