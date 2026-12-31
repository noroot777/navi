import SwiftUI

struct NewTaskView: View {
    var desk: Desk
    /// 建好了是哪条；跑不起来、没定上时带上原因。
    var onCreated: (String, Notice?) -> Void

    enum Page: Hashable { case executor, model, project, batch(project: String), branch(project: String) }

    @Environment(\.dismiss) private var dismiss
    @State private var pages: [Page] = []
    @State private var choice: ExecutorChoice
    @State private var projectId: String?
    @State private var batchId: String?
    @State private var launch = LaunchMode.run
    @State private var at = Date.now.addingTimeInterval(3600)
    @State private var rhythm = Rhythm.daily
    @State private var time = Calendar.current.date(bySettingHour: 9, minute: 0, second: 0, of: .now) ?? .now
    @State private var typed = ""
    /// nil = 听项目的默认。
    @State private var isolated: Bool?
    @State private var refs = BranchRefs()
    @State private var base: String?
    @State private var busy = false
    @State private var problem: String?
    @FocusState private var writing: Bool

    private static let when = "when"
    // 写了一半的连同选的项目一起留着：离开再回来接着写，不会落到别的项目里。
    private static let bodyKey = "new-task", projectKey = "new-task/project"

    init(desk: Desk, onCreated: @escaping (String, Notice?) -> Void) {
        self.desk = desk
        self.onCreated = onCreated
        _choice = State(initialValue: ExecutorChoice(desk: desk))
        let kept = desk.drafts[Self.projectKey]
        _projectId = State(initialValue: !(desk.drafts[Self.bodyKey].isEmpty && desk.drafts.tray(Self.bodyKey).isEmpty) && desk.projects.contains { $0.id == kept } ? kept : desk.projectId)
    }

    private var text: Binding<String> { Binding { desk.drafts[Self.bodyKey] } set: { desk.drafts[Self.bodyKey] = $0; desk.drafts[Self.projectKey] = projectId ?? "" } }
    private var tray: Tray { desk.drafts.tray(Self.bodyKey) }
    private var project: Project? { desk.projects.first { $0.id == projectId } }
    private var onBranch: Bool { project?.isRepo == true && (isolated ?? project?.useWorktreeDefault ?? true) }
    private var ready: Bool {
        project != nil && !(text.wrappedValue.trimmed.isEmpty && tray.isEmpty) && tray.settled && !busy && choice.roster?.isEmpty != true && (launch != .cron || rhythm != .custom || !typed.trimmed.isEmpty)
    }

    var body: some View { ScrollViewReader(content: form) }

    private func form(_ scroller: ScrollViewProxy) -> some View {
        NavigationStack(path: $pages) {
            Form {
                Section {
                    VStack(alignment: .leading, spacing: 4) {
                        TextField("要它做什么", text: text, axis: .vertical).lineLimit(6...14).focused($writing)
                        TrayStrip(tray: tray, desk: desk)
                        AttachButton(tray: tray, desk: desk).padding(.leading, -8)
                    }
                    .keepsTyping()
                }
                Section {
                    ExecutorRows(choice: choice)
                } footer: { executorNote }
                Section {
                    NavigationLink(value: Page.project) { ProjectChoice(desk: desk, project: project) }
                    if let project { NavigationLink(value: Page.batch(project: project.id)) { LabeledContent("分组", value: desk.batches.first { $0.id == batchId }?.label ?? "不分组") } }
                    if project?.isRepo == true {
                        Picker("在哪里改", selection: Binding { onBranch } set: { isolated = $0 }) {
                            Text("单独的工作区").tag(true)
                            Text("直接在项目里").tag(false)
                        }
                        .tint(Theme.muted)
                    }
                    if onBranch, let project {
                        NavigationLink(value: Page.branch(project: project.id)) { LabeledContent("开工分支", value: refs.name(base) ?? "跟随项目") }
                    }
                    if let project, project.isRepo, onBranch != project.useWorktreeDefault {
                        let saving = desk.isMoving(.set, project.id)
                        Button(saving ? "保存中…" : "以后这个项目都\(onBranch ? "用单独的工作区" : "直接在项目里改")") { saveDefault(project) }.disabled(saving)
                    }
                }
                Section {
                    Picker("什么时候跑", selection: $launch) { ForEach(LaunchMode.allCases) { Text($0.label).tag($0) } }.tint(Theme.muted)
                    if launch == .once { DatePicker("时间", selection: $at, in: Date.now...).id(Self.when) }
                    if launch == .cron {
                        Picker("多久一次", selection: $rhythm) { ForEach(Rhythm.choices, id: \.self) { Text($0.label).tag($0) } }.tint(Theme.muted)
                        if rhythm == .custom { TextField("分 时 日 月 周", text: $typed).textInputAutocapitalization(.never).autocorrectionDisabled().monospaced().id(Self.when) }
                        else { DatePicker("时间", selection: $time, displayedComponents: .hourAndMinute).id(Self.when) }
                    }
                } footer: {
                    if launch == .cron { Text(rhythm == .custom ? "0 9 * * 1-5 是工作日 9 点，*/30 * * * * 是每半小时。按电脑那边的时间算。" : "按电脑那边的时间算。") }
                }
            }
            .listRowBackground(Theme.panel)
            .disabled(busy)
            .paper()
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("新建任务")
            .navigationDestination(for: Page.self) { page in
                switch page {
                case .executor: ExecutorPage(choice: choice)
                case .model: ModelPage(choice: choice)
                case .project: ProjectPage(desk: desk, picked: $projectId)
                case .batch(let project): BatchPage(desk: desk, projectId: project, picked: $batchId)
                case .branch(let project): BranchPage(api: desk.api, projectId: project, refs: refs, picked: $base)
                }
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() }.disabled(busy) } }
            .safeAreaInset(edge: .bottom) {
                VStack(alignment: .leading, spacing: 10) {
                    if let problem { Problem(text: problem) }
                    Button(busy ? "提交中…" : launch.button, action: submit).buttonStyle(.primary).disabled(!ready)
                }
                .padding(.horizontal, 16).padding(.vertical, 10).background(Theme.background)
            }
        }
        .interactiveDismissDisabled(busy)
        .task { await choice.load() }
        .task(id: projectId) { if let project, project.isRepo { await refs.load(desk.api, project.id) } }
        .onAppear { writing = text.wrappedValue.isEmpty }
        // 不收掉的话，回来时键盘自己又弹出来，盖住底下的提交键。
        .onChange(of: pages) { writing = false }
        // 定时多出来的几行在最底下：等键盘收完、表单落定，把它们露出来。
        .onChange(of: launch) {
            writing = false
            guard launch == .once || launch == .cron else { return }
            Task {
                try? await Task.sleep(for: .milliseconds(400))
                withAnimation { scroller.scrollTo(Self.when, anchor: .center) }
            }
        }
        .onChange(of: tray.items.count) { desk.drafts[Self.projectKey] = projectId ?? "" }
        .onChange(of: projectId) {
            batchId = nil
            base = nil
            refs = BranchRefs()
            desk.drafts[Self.projectKey] = projectId ?? ""
        }
    }

    @ViewBuilder private var executorNote: some View {
        if let roster = choice.roster {
            if roster.isEmpty { Text("那台电脑上一个能用的智能体都没有，建出来也跑不起来。先在电脑上装一个。").foregroundStyle(Theme.warn) }
            else if !roster.canUse(choice.pick) {
                Text(roster.installed == nil ? "没查到那台电脑上装了哪些智能体，这个不一定能跑起来。" : "那台电脑上没检测到 \(choice.pick.agentType)，很可能跑不起来。").foregroundStyle(Theme.warn)
            }
        }
    }

    private func saveDefault(_ project: Project) {
        let wanted = onBranch
        problem = nil
        Task {
            let result = await desk.setWorktreeDefault(project.id, wanted)
            // 等的这会儿换了项目：现在选的是给那个项目的，别动。
            guard projectId == project.id else { return }
            if let missed = result.notice("没存上") { problem = "\(missed.title)：\(missed.message)" }
            else if case .done = result, isolated == wanted { isolated = nil }
        }
    }

    private func submit() {
        guard let project else { return }
        let written = text.wrappedValue, say = written.trimmed
        if launch == .once, at <= .now { problem = "定的时间已经过了，换一个"; return }
        let cron = rhythm == .custom ? typed.trimmed : rhythm.cron(at: time)
        if launch == .cron, let wrong = Cron.error(cron) { problem = wrong; return }
        let title = Transcript.lines(say).lazy.map { String($0).trimmed }.first { !$0.isEmpty } ?? "新任务"
        let pick = choice.pick, isolated = onBranch
        let when: TaskOrder.When = switch launch {
        case .run: .run
        case .create: .create
        case .once: .once(at)
        case .cron: .cron(cron)
        }
        let order = TaskOrder(
            task: API.NewTask(projectId: project.id, groupId: batchId, title: String(title.prefix(40)), body: say, attachments: tray.paths, agentType: pick.agentType, executorId: pick.executorId, model: pick.model, reasoningEffort: pick.effort, useWorktree: isolated, worktreeBase: isolated ? base : nil),
            when: when)
        busy = true
        problem = nil
        Task {
            do {
                // 任务已经在了：后面哪一步没成都照样进去，说清差了什么，不留在这儿让人再建一条。
                let made = try await desk.place(order)
                desk.drafts.sent(Self.bodyKey, written)
                Tray.release(tray.take())
                desk.projectId = project.id
                await desk.refresh()
                onCreated(made.task.id, made.notice)
                dismiss()
            } catch {
                problem = error.said
                busy = false
            }
        }
    }
}

/// 放进哪个分组；没有合适的当场建一个。
private struct BatchPage: View {
    var desk: Desk
    var projectId: String
    @Binding var picked: String?
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var busy = false
    @State private var problem: String?
    /// 已经退出这一页：晚到的「建好了」不去改人后来的选择。
    @State private var left = false

    var body: some View {
        List {
            Section {
                ChoiceRow(title: "不分组", picked: picked == nil) { use(nil) }
                ForEach(desk.batches.filter { $0.projectId == projectId && $0.ownerTaskId == nil }) { batch in
                    ChoiceRow(title: batch.label, picked: picked == batch.id) { use(batch.id) }
                }
            }
            Section {
                HStack {
                    TextField("新建分组", text: $name).submitLabel(.done).onSubmit(create)
                    if !name.trimmed.isEmpty { Button("新建", action: create).fontWeight(.semibold).buttonStyle(.borderless).disabled(busy) }
                }
                .listRowBackground(Theme.panel)
                if let problem { Problem(text: problem).listRowBackground(Theme.panel) }
            }
        }
        .paper()
        .navigationTitle("分组")
        .navigationBarTitleDisplayMode(.inline)
        .onDisappear { left = true }
    }

    private func use(_ id: String?) { picked = id; dismiss() }

    private func create() {
        guard !name.trimmed.isEmpty, !busy else { return }
        let named = name.trimmed
        busy = true
        Task {
            do {
                let batch = try await desk.api.createBatch(name: named, projectId: projectId)
                desk.add(batch)
                if !left { use(batch.id) }
            } catch { problem = error.said }
            busy = false
        }
    }
}

/// 一个项目的分支清单。
@MainActor @Observable
final class BranchRefs {
    private(set) var branches: Branches?
    private(set) var fetching = false
    private(set) var problem: String?

    func load(_ api: API, _ projectId: String) async {
        do { branches = try await api.branches(projectId); problem = nil } catch { if !Task.isCancelled { problem = "没读到分支：\(error.said)" } }
    }

    /// 先把远端拉到本地，再重读清单；失败了旧清单留着。
    func fetch(_ api: API, _ projectId: String) async {
        guard !fetching else { return }
        fetching = true
        defer { fetching = false }
        do { try await api.fetchRemotes(projectId) } catch { problem = "没拉到远端：\(error.said)"; return }
        await load(api, projectId)
    }

    func name(_ base: String?) -> String? { base.map { base in branches?.remoteBranches.first { $0.fullRef == base }?.ref ?? base } }
}

/// 新工作区从哪条分支开工。远端分支的成果合进本地同名的那条。
private struct BranchPage: View {
    var api: API
    var projectId: String
    var refs: BranchRefs
    @Binding var picked: String?
    @Environment(\.dismiss) private var dismiss
    @State private var search = ""

    private func hit(_ name: String) -> Bool { search.trimmed.isEmpty || name.localizedCaseInsensitiveContains(search.trimmed) }

    var body: some View {
        List {
            if search.trimmed.isEmpty { ChoiceRow(title: "跟随项目", detail: "项目那时候在哪条分支就是哪条", picked: picked == nil) { use(nil) } }
            if let problem = refs.problem { Problem(text: problem).listRowBackground(Theme.panel) }
            if let found = refs.branches {
                let local = found.branches.filter(hit)
                if !local.isEmpty { Section("本地") { ForEach(local, id: \.self) { name in ChoiceRow(title: name, picked: picked == name) { use(name) } } } }
                if !found.remotes.isEmpty {
                    Section {
                        ForEach(found.remoteBranches.filter { hit($0.ref) }, id: \.fullRef) { branch in
                            ChoiceRow(title: branch.ref, detail: "合进 \(branch.branch)\(found.branches.contains(branch.branch) ? "" : "（会新建）")", picked: picked == branch.fullRef) { use(branch.fullRef) }
                        }
                    } header: {
                        HStack {
                            Text("远端")
                            Spacer()
                            Button(refs.fetching ? "刷新中…" : "刷新") { Task { await refs.fetch(api, projectId) } }.font(.footnote.weight(.medium)).disabled(refs.fetching).textCase(nil)
                        }
                    }
                }
            } else if refs.problem == nil { ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear) }
        }
        .paper()
        .searchable(text: $search, placement: .navigationBarDrawer(displayMode: .always), prompt: "找分支")
        .navigationTitle("开工分支")
        .navigationBarTitleDisplayMode(.inline)
        .task { if refs.branches == nil { await refs.load(api, projectId) } }
    }

    private func use(_ base: String?) { picked = base; dismiss() }
}
