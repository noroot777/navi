import SwiftUI

@main
struct NaviApp: App {
    @State private var model = AppModel()

    var body: some Scene {
        WindowGroup {
            RootView().environment(model).tint(Theme.ink).tapAwayEndsTyping()
        }
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var phase

    /// 整张列表多久拉一轮。看着某一条任务时它自己会拉那一条，列表放慢：任务多的时候一轮就是几百 KB。
    private static let every: Duration = .seconds(5), behind: Duration = .seconds(30)

    private var onTask: Bool { if case .task = model.path.last { true } else { false } }

    private struct Poll: Equatable {
        var active: Bool
        var onTask: Bool
        var connection: ObjectIdentifier?
    }

    var body: some View {
        @Bindable var model = model
        NavigationStack(path: $model.path) {
            Group {
                if let connection = model.connection { HomeView(connection: connection) } else { ConnectView() }
            }
            .navigationDestination(for: Route.self) { route in
                switch route {
                case .task(let id): if let desk = model.connection?.desk { TaskView(desk: desk, id: id) }
                case .subtasks(let id): if let desk = model.connection?.desk { SubtasksView(desk: desk, id: id) }
                case .batches: if let desk = model.connection?.desk { BatchesView(desk: desk) }
                case .settings: SettingsView()
                case .connect: ConnectView()
                }
            }
        }
        .alert(model.notice?.title ?? "", isPresented: Binding(get: { model.notice != nil }, set: { if !$0 { model.notice = nil } }), presenting: model.notice) { _ in
        } message: { Text($0.message) }
        // 只在看着的时候拉；回到前台当场补一轮。
        .task(id: Poll(active: phase == .active, onTask: onTask, connection: model.connection.map(ObjectIdentifier.init))) {
            guard phase == .active, let connection = model.connection else { return }
            while !Task.isCancelled {
                await connection.refresh()
                // 不等它：一张画得慢的图别拖住下一轮列表。
                if let desk = connection.desk, desk.loaded, desk.trouble == nil { Task { await connection.avatars.fetch(desk.projects, from: desk.api) } }
                try? await Task.sleep(for: onTask && connection.desk?.trouble == nil ? Self.behind : Self.every)
            }
        }
        // 换了一台电脑：开着的任务是上一台的，退回列表。设置和连接页留着，换连接就发生在那里。
        .onChange(of: model.connection?.desk.map(ObjectIdentifier.init)) {
            if model.path.first != .settings && model.path.first != .connect { model.path = [] }
        }
    }
}
