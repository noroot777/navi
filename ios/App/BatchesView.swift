import SwiftUI

/// 整组的运行、暂停。按下先变过来，没办成再说。
struct BatchButtons: View {
    @Environment(AppModel.self) private var app
    var desk: Desk
    var batch: Batch
    var members: [TaskItem]
    @State private var busy = false

    var body: some View {
        let can = batch.actions(members)
        HStack(spacing: 4) {
            if can.canPause { button("暂停", "pause.fill", paused: true) { try await desk.api.pauseBatch(batch.id) } }
            if can.canRun { button(batch.paused ? "继续" : "运行", "play.fill", paused: false) { try await desk.api.runBatch(batch.id) } }
        }
        .disabled(busy || desk.saving.contains(batch.id))
    }

    private func button(_ label: String, _ icon: String, paused: Bool, _ work: @escaping () async throws -> Void) -> some View {
        Button {
            busy = true
            let saved = desk.change(batch: batch.id, { $0.paused = paused }, by: work)
            Task {
                if let error = await saved.value { app.notice = Notice("没能\(label)「\(batch.name)」", error) }
                await desk.refresh()
                busy = false
            }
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
        Task {
            do { try await desk.api.deleteBatch(batch.id); desk.drop(batch: batch.id) } catch { app.notice = Notice("没删掉", error) }
            await desk.refresh()
        }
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

    /// 上一笔没存完，开关先锁着。名字不锁：改了排在后面存。
    private var saving: Bool { desk.saving.contains(batch.id) }

    var body: some View {
        VStack(spacing: 10) {
            HStack {
                TextField("分组名", text: $name).font(.callout.weight(.semibold)).focused($naming).submitLabel(.done)
                Text("\(members.count) 个任务").font(.footnote).foregroundStyle(Theme.muted)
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
        let next = name.trimmed
        if next.isEmpty { name = batch.name } else if next != batch.name { save(name: next) }
    }

    private func save(name: String? = nil, mode: BatchMode? = nil) {
        guard mode == nil || mode != batch.mode else { return }
        let id = batch.id
        let saved = desk.change(batch: id) {
            if let name { $0.name = name }
            if let mode { $0.mode = mode }
        } by: { try await desk.api.patchBatch(id, name: name, mode: mode) }
        Task {
            if let error = await saved.value {
                app.notice = Notice("分组没改成", error)
                if name != nil, !naming { self.name = desk.batches.first { $0.id == id }?.name ?? self.name }
            }
            await desk.refresh()
        }
    }
}
