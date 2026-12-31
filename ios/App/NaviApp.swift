import SwiftUI

@main
struct NaviApp: App {
    @UIApplicationDelegateAdaptor private var delegate: AppDelegate

    var body: some Scene {
        WindowGroup {
            RootView().environment(delegate.model).tint(Theme.ink).tapAwayEndsTyping()
        }
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var phase

    /// 整张列表多久拉一轮。看着某一条任务时它自己会拉那一条，列表放慢：任务多的时候一轮就是几百 KB。
    private static let every: Duration = .seconds(5), behind: Duration = .seconds(30)

    private var onTask: Bool { switch model.path.last { case .task, .bot: true; default: false } }

    private struct Poll: Equatable {
        var active: Bool
        var onTask: Bool
        var connection: ObjectIdentifier?
    }

    private struct Seen: Equatable {
        var active: Bool
        var note: PushNote?
    }

    /// 两台电脑上可能有编号一样的任务、分组：换了电脑就是另一页，页面里记着的、正要发出去的都不带过去。
    private struct Page: Hashable {
        var desk: ObjectIdentifier
        var route: Route
    }

    @ViewBuilder private func page(_ route: Route, on desk: Desk) -> some View {
        switch route {
        // Bot 的对话也是一条任务，但不能当普通任务打开：那一页上有归档和删除。
        case .task(let id): if let bot = desk.task(id)?.botId { BotView(desk: desk, id: bot) } else { TaskView(desk: desk, id: id) }
        case .bot(let id): BotView(desk: desk, id: id)
        case .botTasks(let id): BotTasksView(desk: desk, id: id)
        case .subtasks(let id): SubtasksView(desk: desk, id: id)
        case .batches: BatchesView(desk: desk)
        case .settings, .connect: EmptyView()
        }
    }

    var body: some View {
        @Bindable var model = model
        NavigationStack(path: $model.path) {
            Group {
                if let connection = model.connection { HomeView(connection: connection) } else { ConnectView() }
            }
            .navigationDestination(for: Route.self) { route in
                switch route {
                case .settings: SettingsView()
                case .connect: ConnectView()
                case .task, .subtasks, .bot, .botTasks, .batches:
                    if let desk = model.connection?.desk { page(route, on: desk).id(Page(desk: ObjectIdentifier(desk), route: route)) }
                }
            }
        }
        .id(model.sweep)
        .overlay { if model.reaching != nil { ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity).background(Theme.background) } }
        .alert(model.notice?.title ?? "", isPresented: Binding(get: { model.notice != nil }, set: { if !$0 { model.notice = nil } }), presenting: model.notice) { _ in
        } message: { Text($0.message) }
        // 只在看着的时候拉；回到前台当场补一轮。
        .task(id: Poll(active: phase == .active, onTask: onTask, connection: model.connection.map(ObjectIdentifier.init))) {
            guard phase == .active, let connection = model.connection else { return }
            while !Task.isCancelled {
                await connection.refresh()
                // 不等它：一张画得慢的图别拖住下一轮列表。
                if let desk = connection.desk, desk.loaded, desk.trouble == nil { Task { await connection.avatars.fetch(desk.projects, bots: desk.bots.faces(desk.tasks), from: desk.api) } }
                try? await Task.sleep(for: onTask && connection.desk?.trouble == nil ? Self.behind : Self.every)
            }
        }
        .task(id: Seen(active: phase == .active, note: model.watching)) {
            if phase == .active, let note = model.watching { await ApplePhone.shared.sweep(note) }
        }
        .onChange(of: phase) { if phase == .active { model.notifier.refresh() } }
    }
}
