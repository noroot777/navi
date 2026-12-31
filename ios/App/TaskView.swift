import SwiftUI

/// 一条任务：顶上是它现在怎么样，中间是会话，底下接着说。
struct TaskView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.scenePhase) private var phase
    @Environment(\.colorScheme) private var scheme
    @State private var model: TaskModel
    @State private var busy = false
    @State private var stopping = false
    /// 要删，先摆出它还留着什么。
    @State private var asking: WorkspaceLeftover?
    @State private var stuck: Stuck?
    @State private var selecting: Selecting?
    @State private var inspecting: StepPick?
    @State private var machines = false
    /// 派审查的那张表单开着。
    @State private var reviewing = false
    @State private var ground = FoldGround()
    @State private var fold = HeadFold()
    @State private var away = false
    /// 正在答提问：底下的回复框让开，键盘上面只留一个框。
    @FocusState private var answering: Bool

    private let desk: Desk
    private let id: String

    init(desk: Desk, id: String) {
        self.desk = desk
        self.id = id
        _model = State(initialValue: TaskModel(id: id, desk: desk))
    }

    private struct Selecting: Identifiable { var text: String; var id: String { text } }
    /// 任务删了，工作区或分支 git 不让删。
    private struct Stuck { var leftover: WorkspaceLeftover; var projectId: String; var why: String }
    private struct Watch: Equatable {
        var active: Bool
        var status: TaskStatus?
        var round: Int?
    }

    private var task: TaskItem? { desk.task(id) }

    var body: some View {
        Group {
            if let stuck {
                LinkWait(text: "任务已删除，但工作区或分支没删掉。\n\n\(stuck.why)\n\n强制删除会把里面的改动直接丢掉。") {
                    Button("先留着", action: leave).buttonStyle(.primary)
                    Button("强制删除", role: .destructive) { force(stuck) }.fontWeight(.medium).foregroundStyle(Theme.danger).frame(minHeight: 44).disabled(busy)
                }
            } else if let task { page(task) }
            else if desk.loaded { LinkWait(text: "这个任务已经不在了") { Button("回到列表", action: leave).buttonStyle(.primary) } }
            else { ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity) }
        }
        .background(Theme.background)
        .navigationBarTitleDisplayMode(.inline)
        // 系统按底下的内容挑深浅：看完一张深色大图回来，状态栏会一直是白字，滚一下才好。
        .toolbarColorScheme(scheme, for: .navigationBar)
        .task(id: Watch(active: phase == .active, status: task?.status, round: task?.verifyRound)) {
            if phase == .active { await model.watch() }
        }
        .sheet(item: $selecting) { SelectTextView(text: $0.text) }
        .sheet(item: $inspecting) { pick in StepSheet(pick: pick) { [api = desk.api, id] in try await api.step(id, pick.key, pick.row) } }
        .sheet(isPresented: $reviewing) { ReviewSheet(board: model.review) }
        .onChange(of: model.review.landed) { if model.review.isRunning { toEnd() } }
        // 表单开着就写在表单上。离开这一页的时候才有结果的，回来再说。
        .onChange(of: model.review.said, initial: true) {
            if let said = model.review.said, !reviewing {
                app.notice = said
                model.review.said = nil
            }
        }
        .sheet(isPresented: $machines) { if let connection = app.connection { MachineSheet(connection: connection) } }
        .alert("删除任务？", isPresented: Binding(get: { asking != nil }, set: { if !$0 { asking = nil } }), presenting: asking) { leftover in
            if leftover.isEmpty { Button("删除", role: .destructive) { delete(nil) } }
            else {
                Button("连工作区和分支一起删", role: .destructive) { delete(leftover) }
                Button("只删任务", role: .destructive) { delete(nil) }
            }
            Button("取消", role: .cancel) {}
        } message: { leftover in
            Text(["「\(task?.displayTitle ?? "")」删了就找不回来。", leftover.path.map { "工作区 \($0)" }, leftover.branch.map { "分支 \($0)" }].compactMap { $0 }.joined(separator: "\n"))
        }
    }

    private func page(_ task: TaskItem) -> some View {
        let workers = desk.tasks.filter { $0.parentId == id }
        return talk(task)
            .safeAreaInset(edge: .top, spacing: 0) {
                TaskHead(desk: desk, task: task, fold: fold) {
                    if let connection = app.connection { LinkBanner(connection: connection, desk: desk) { machines = true } }
                } key: { key(task) }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) { if !answering { ReplyBar(task: task, model: model, sent: toEnd) { reviewing = true } } }
            .toolbar {
                ToolbarItem(placement: .principal) { TaskBarTitle(task: task, line: task.statusLine(workers: workers), fold: fold) }
                if fold.folded, case let key = key(task, compact: true), key.move != nil { ToolbarItem(placement: .topBarTrailing) { key } }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu("更多操作", systemImage: "ellipsis") {
                        if let review = model.review.entry {
                            Button(review.label, systemImage: "magnifyingglass") { reviewing = true }.disabled(!review.enabled || model.review.sending != nil)
                        }
                        if task.archived { Button("取消归档", systemImage: "tray.and.arrow.up", action: unarchive) }
                        else if task.status.canArchive { Button("归档", systemImage: "archivebox", action: archive) }
                        Button("删除", systemImage: "trash", role: .destructive, action: askDelete)
                    }
                    .disabled(busy)
                }
            }
    }

    private func key(_ task: TaskItem, compact: Bool = false) -> MoveKey {
        MoveKey(task: task, model: model, busy: busy, stopping: stopping, compact: compact) { make($0, task) }
    }

    private func toEnd() {
        fold.letGo()
        ground.toEnd()
    }

    private func talk(_ task: TaskItem) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                if let body = model.body, !(body.text.isEmpty && body.attachments.isEmpty) { Brief(said: body, desk: desk) { selecting = Selecting(text: $0) } }
                Talk(stretches: model.stretches, desk: desk, live: task.isLive, steps: model.steps) { selecting = Selecting(text: $0) } inspect: { inspecting = $0 }
                if let echo = model.echo { UserLine(said: echo.said, desk: desk) { selecting = Selecting(text: $0) }.opacity(0.6) }
                if task.isLive, let thinking = model.thinking { ThinkingLine(text: thinking) }
                if let problem = model.problem { Problem(text: problem).padding(.top, 20) }
                else if !model.loaded, desk.trouble == nil { ProgressView().frame(maxWidth: .infinity).padding(.top, 32) }
                else if model.loaded, model.lines.isEmpty, model.echo == nil, model.thinking == nil, task.question == nil {
                    Text("还没有输出").font(.subheadline).foregroundStyle(Theme.faint).frame(maxWidth: .infinity).padding(.top, 32)
                }
                if let result = model.commandResult {
                    MarkdownView(blocks: result).padding(14).background(Theme.panel, in: .rect(cornerRadius: 14)).padding(.top, 20).accessibilityLabel("命令结果")
                }
                if task.question != nil { QuestionCard(task: task, model: model, typing: $answering).padding(.top, 20) }
                if let problem = model.review.problem { Problem(text: problem).padding(.top, 24) }
                if !model.review.rounds.isEmpty { ReviewRounds(board: model.review).padding(.top, 24) }
            }
            .padding(16)
            .foldPage(ground)
        }
        .holdsFolds(ground)
        .foldsHead(fold)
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
    }

    // MARK: 动作

    private func act(_ work: @escaping () async -> Void) {
        guard !busy else { return }
        busy = true
        Task { await work(); busy = false }
    }

    private func make(_ move: TaskItem.Move, _ task: TaskItem) {
        guard move == .stop else { return act { if let missed = await TaskMoves.make(move, task, desk) { app.notice = missed } } }
        // 停止不排在别的后面：运行那一下没回音，也得当场发得出去。
        guard !stopping else { return }
        stopping = true
        Task {
            if let missed = await TaskMoves.make(move, task, desk) { app.notice = missed }
            stopping = false
        }
    }

    private func archive() {
        guard let task else { return }
        act {
            let result = await TaskMoves.archive(task, desk)
            if result.done { leave() }
            app.notice = result.notice
        }
    }

    private func unarchive() {
        guard let task else { return }
        act { app.notice = await TaskMoves.unarchive(task, desk) }
    }

    /// 任务一删，留在磁盘上的工作区和分支在界面上就再没有入口了：先问清楚还留着什么。
    private func askDelete() {
        act {
            do { asking = try await desk.api.workspace(id) } catch { app.notice = Notice("现在删不了", error) }
        }
    }

    private func delete(_ leftover: WorkspaceLeftover?) {
        guard let projectId = task?.projectId else { return }
        act {
            do {
                let result = try await desk.api.delete(id, with: leftover)
                if let why = result.cleanup?.problem, let rest = result.leftover, !rest.isEmpty { stuck = Stuck(leftover: rest, projectId: projectId, why: why) } else { leave() }
            } catch { app.notice = Notice("删除失败", error) }
        }
    }

    private func force(_ stuck: Stuck) {
        act {
            do {
                if let why = try await desk.api.forceDiscard(projectId: stuck.projectId, task: id, stuck.leftover).problem { self.stuck?.why = why } else { leave() }
            } catch { app.notice = Notice("强制删除失败", error) }
        }
    }

    private func leave() {
        // 等应答的这会儿可能已经换到另一台电脑，那边也有一条同号的。
        if app.connection?.desk === desk, app.path.last == .task(id) { app.path.removeLast() }
        Task { await desk.refresh() }
    }
}

/// 当初写下的需求。长的先收着，不把会话挤出屏幕。
private struct Brief: View {
    var said: UserText
    var desk: Desk
    var select: (String) -> Void
    @State private var open = false
    @State private var blocks: [Markdown.Block] = []

    private var text: String { said.text }
    private var long: Bool { text.count > 220 || text.split(separator: "\n", omittingEmptySubsequences: false).count > 6 }

    var body: some View {
        VStack(alignment: .leading, spacing: long ? 0 : 8) {
            if !text.isEmpty {
                Fold(open: $open) { toggle in
                    VStack(alignment: .leading, spacing: 0) {
                        MarkdownView(blocks: blocks)
                            .frame(maxHeight: long && !open ? 132 : nil, alignment: .top)
                            .clipped()
                            .contentShape(.rect)
                            .onLongPressGesture { select(text) }
                        if long {
                            Button(action: toggle) {
                                Text(open ? "收起" : "展开全文").font(.footnote.weight(.medium)).foregroundStyle(Theme.muted)
                                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            .background(Theme.raised)
                            .pinned(to: .bottom)
                        }
                    }
                }
            }
            if !said.attachments.isEmpty { MessageAttachments(paths: said.attachments, desk: desk, alignment: .leading, plate: Theme.panel) }
        }
        .padding(.horizontal, 14).padding(.top, 12).padding(.bottom, long && said.attachments.isEmpty ? 4 : 12)
        .background(Theme.raised, in: .rect(cornerRadius: 16))
        .task(id: text) { blocks = Markdown.parse(text) }
    }
}
