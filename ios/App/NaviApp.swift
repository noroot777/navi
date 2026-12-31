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

    private var onTask: Bool { if case .task = model.path.last { true } else { false } }

    private struct Poll: Equatable {
        var active: Bool
        var onTask: Bool
        var connection: ObjectIdentifier?
    }

    private struct Seen: Equatable {
        var active: Bool
        var note: PushNote?
    }

    var body: some View {
        @Bindable var model = model
        NavigationStack(path: $model.path) {
            Group {
                if let connection = model.connection { HomeView(connection: connection) } else { ConnectView() }
            }
            .navigationDestination(for: Route.self) { route in
                switch route {
                case .task(let id): if let desk = model.connection?.desk { TaskView(desk: desk, id: id).id(route) }
                case .subtasks(let id): if let desk = model.connection?.desk { SubtasksView(desk: desk, id: id) }
                case .batches: if let desk = model.connection?.desk { BatchesView(desk: desk) }
                case .settings: SettingsView()
                case .connect: ConnectView()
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
                try? await Task.sleep(for: onTask && connection.desk?.trouble == nil ? Self.behind : Self.every)
            }
        }
        .task(id: Seen(active: phase == .active, note: model.watching)) {
            if phase == .active, let note = model.watching { await ApplePhone.shared.sweep(note) }
        }
        .onChange(of: phase) { if phase == .active { model.notifier.refresh() } }
    }
}
