import SwiftUI

/// 跟一个 Bot 的对话。会话和输入都是任务页那一套（对话本身就是一条任务），只是没有任务才有的那些动作。
struct BotView: View {
    @Environment(AppModel.self) private var app
    var desk: Desk
    var id: String

    var body: some View {
        Group {
            if let bot = desk.bots.bot(id) { BotTalk(desk: desk, bot: bot).id(bot.taskId) }
            else if desk.bots.loaded {
                LinkWait(text: "这个 Bot 已经不在了") {
                    Button("回到列表") { if app.path.last == .bot(id) { app.path.removeLast() } }.buttonStyle(.primary)
                }
            } else { ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity) }
        }
        .background(Theme.background)
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct BotTalk: View {
    @Environment(AppModel.self) private var app
    @Environment(\.scenePhase) private var phase
    @Environment(\.colorScheme) private var scheme
    @State private var model: TaskModel
    @State private var ground = FoldGround()
    @State private var stopping = false
    @State private var machines = false
    @FocusState private var answering: Bool

    private let desk: Desk
    private let bot: Bot

    init(desk: Desk, bot: Bot) {
        self.desk = desk
        self.bot = bot
        _model = State(initialValue: TaskModel(id: bot.taskId, desk: desk, bot: true))
    }

    private struct Watch: Equatable { var active: Bool; var status: TaskStatus? }
    private struct Seen: Equatable { var through: String?; var here: Bool }

    private var task: TaskItem? { desk.task(bot.taskId) }
    /// 对话此刻就摆在人眼前。
    private var here: Bool { phase == .active && (app.path.last == .bot(bot.id) || app.path.last == .task(bot.taskId)) && model.loaded && model.problem == nil }

    var body: some View {
        content
            .safeAreaInset(edge: .top, spacing: 0) {
                VStack(spacing: 0) { if let connection = app.connection { LinkBanner(connection: connection, desk: desk) { machines = true } } }
                    .frame(maxWidth: .infinity).background(Theme.background)
            }
            .toolbarColorScheme(scheme, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    HStack(spacing: 8) {
                        BotFace(avatar: bot.avatar, name: bot.name, desk: desk, size: 24)
                        Text(bot.name).font(.headline).lineLimit(1).accessibilityAddTraits(.isHeader)
                    }
                    .dynamicTypeSize(...DynamicTypeSize.xxLarge)
                }
                if task?.move == .stop { ToolbarItem(placement: .topBarTrailing) { Button("停止", systemImage: "stop.fill", action: stop).disabled(stopping) } }
                ToolbarItem(placement: .topBarTrailing) { BotTasksLink(desk: desk, bot: bot) }
            }
            .environment(\.mentions, desk)
            .environment(\.talkingTo, bot)
            .environment(\.openURL, OpenURLAction { url in
                guard let id = TaskRef.id(url) else { return .systemAction }
                if case .task = desk.mention(id) { app.path.append(.task(id)) }
                return .handled
            })
            .task(id: Watch(active: phase == .active, status: task?.status)) { if phase == .active { await model.watch() } }
            .task(id: model.mentioned) {
                while !Task.isCancelled {
                    await desk.bots.seek(model.mentioned, besides: desk.tasks)
                    try? await Task.sleep(for: .seconds(9))
                }
            }
            // 说完一轮，多半也派了活：列表别等到下一拍。
            .onChange(of: task?.isLive) { if task?.isLive == false { Task { await desk.refresh() } } }
            .task(id: Seen(through: model.shownThrough, here: here)) {
                guard here, let through = model.shownThrough else { return }
                // 上面盖着别的东西，等它收了才算看到。
                while ApplePhone.isCovered { do { try await Task.sleep(for: .seconds(1)) } catch { return } }
                desk.bots.saw(bot.taskId, through: through)
            }
            .sheet(isPresented: $machines) { if let connection = app.connection { MachineSheet(connection: connection) } }
    }

    @ViewBuilder private var content: some View {
        if let task {
            TalkPage(task: task, model: model, ground: ground, answering: $answering, toEnd: ground.toEnd) { _ in } bottom: {} blank: {
                VStack(spacing: 12) {
                    BotFace(avatar: bot.avatar, name: bot.name, desk: desk, size: 64)
                    Text(bot.name).font(.headline)
                }
                .frame(maxWidth: .infinity).padding(.top, 96).accessibilityElement(children: .combine)
            }
            .safeAreaInset(edge: .bottom, spacing: 0) { if !answering { ReplyBar(task: task, model: model, sent: ground.toEnd) } }
        } else if let problem = model.problem { LinkWait(text: problem) {} }
        else { Group { if desk.trouble == nil { ProgressView() } }.frame(maxWidth: .infinity, maxHeight: .infinity) }
    }

    private func stop() {
        guard let task, !stopping else { return }
        stopping = true
        Task {
            if let missed = await TaskMoves.make(.stop, task, desk) { app.notice = missed }
            stopping = false
        }
    }
}

/// 去它派出去的任务。有在跑的，图标跟列表里一样会动。
private struct BotTasksLink: View {
    @Environment(AppModel.self) private var app
    var desk: Desk
    var bot: Bot

    var body: some View {
        let mine = desk.tasks.filter { $0.dispatchedBy == bot.taskId && !$0.archived }
        let moving = mine.contains { task in task.isMoving(workers: task.isTeamLead ? desk.tasks.filter { $0.parentId == task.id } : []) }
        if !mine.isEmpty {
            Button { app.path.append(.botTasks(bot.id)) } label: {
                Image(systemName: "list.bullet.indent").fontWeight(moving ? .bold : .regular).foregroundStyle(moving ? Theme.run : Theme.ink).beating(moving)
            }
            .accessibilityLabel("派出去的任务").accessibilityValue(moving ? "有任务在跑" : "")
        }
    }
}

/// 一个 Bot 派出去的任务，按天列。
struct BotTasksView: View {
    @Environment(AppModel.self) private var app
    @State private var model: BotDays
    @State private var machines = false
    private let desk: Desk
    private let id: String

    init(desk: Desk, id: String) {
        self.desk = desk
        self.id = id
        _model = State(initialValue: BotDays(bot: id, desk: desk))
    }

    /// 它又派了一条、归档了一条，就重问一遍。
    private var mine: Set<String> {
        guard let talk = desk.bots.bot(id)?.taskId else { return [] }
        return Set(desk.tasks.filter { $0.dispatchedBy == talk && !$0.archived }.map(\.id))
    }

    var body: some View {
        TimelineView(.everyMinute) { clock in
            let lineage = Lineage(desk.tasks)
            List {
                ForEach(model.days) { day in
                    let rows = model.rows(day)
                    if !rows.isEmpty {
                        Section {
                            ForEach(rows) { task in TaskRow(desk: desk, task: task, lineage: lineage, now: clock.date, project: desk.projects.first { $0.id == task.projectId }?.name) }
                        } header: {
                            Text(day.label(now: clock.date)).font(.footnote.weight(.semibold)).foregroundStyle(Theme.muted)
                                .frame(maxWidth: .infinity, minHeight: 40, alignment: .leading)
                                .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
                                .background(Theme.background)
                        }
                    }
                }
            }
            .listStyle(.plain)
            .paper()
            .environment(\.defaultMinListRowHeight, 0)
            .refreshable {
                async let list: Void? = app.connection?.refresh()
                async let days: Void = model.load()
                _ = await (list, days)
            }
            .overlay {
                if let problem = model.problem, model.days.isEmpty { Problem(text: problem).padding(32) }
                else if !model.loaded, desk.trouble == nil { ProgressView() }
                else if model.loaded, model.days.isEmpty { Text("还没派过任务").font(.subheadline).foregroundStyle(Theme.muted) }
            }
        }
        .task(id: mine) { await model.load() }
        .safeAreaInset(edge: .top, spacing: 0) { if let connection = app.connection { LinkBanner(connection: connection, desk: desk) { machines = true } } }
        .sheet(isPresented: $machines) { if let connection = app.connection { MachineSheet(connection: connection) } }
        .navigationTitle("派出去的任务")
        .navigationBarTitleDisplayMode(.inline)
    }
}
