import SwiftUI

/// 左边的抽屉：顶上是连着哪儿和新建项目，中间是项目，底下是设置。点菜单键或者从左边缘拉出来，点空白或往回推收起。
struct ProjectDrawer: View {
    @Environment(AppModel.self) private var model
    var connection: Connection
    var desk: Desk
    @Binding var open: Bool
    var newProject: () -> Void

    static let motion = Animation.snappy(duration: 0.26)
    private static let width: CGFloat = 296
    @GestureState(resetTransaction: Transaction(animation: motion)) private var drag: CGFloat = 0

    /// 0 = 收着，1 = 全开。
    private var progress: CGFloat { min(1, max(0, (open ? 1 : 0) + drag / Self.width)) }

    private var pull: some Gesture {
        DragGesture(minimumDistance: 8, coordinateSpace: .global)
            .updating($drag) { value, drag, _ in drag = value.translation.width }
            .onEnded { value in
                let end = (open ? 1 : 0) + value.predictedEndTranslation.width / Self.width
                withAnimation(Self.motion) { open = end > 0.5 }
            }
    }

    var body: some View {
        ZStack(alignment: .leading) {
            Color.black.opacity(0.5 * progress).ignoresSafeArea()
                .allowsHitTesting(open)
                .onTapGesture { close() }
                .gesture(pull, isEnabled: open)
                .accessibilityHidden(true)
            // 收着时左边缘这一条管拉出来；上面让开导航栏。
            Color.clear.frame(width: 20).contentShape(.rect).gesture(pull, isEnabled: !open).allowsHitTesting(!open).accessibilityHidden(true)
            panel
                .frame(width: Self.width)
                .background(Theme.panel, ignoresSafeAreaEdges: .all)
                .offset(x: (progress - 1) * (Self.width + 1))
                .gesture(pull, isEnabled: open)
                .accessibilityHidden(!open)
        }
    }

    private var panel: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 7) {
                Text(link).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.ink).lineLimit(1).accessibilityAddTraits(.isHeader)
                Circle().fill(desk.trouble == nil && desk.loaded ? Theme.ok : Theme.faint).frame(width: 7, height: 7).accessibilityHidden(true)
                Spacer()
                Button { close(); newProject() } label: { Image(systemName: "plus").font(.body.weight(.medium)).foregroundStyle(Theme.muted).frame(width: 44, height: 44) }.accessibilityLabel("新建项目")
            }
            .padding(.leading, 20).padding(.trailing, 6)
            ProjectRows(desk: desk, drawer: $open)
            Button { close(); model.path.append(.settings) } label: {
                ProjectLine(title: Text("设置")) { Image(systemName: "gearshape").font(.body.weight(.medium)).foregroundStyle(Theme.muted) }
            }
            .buttonStyle(.plain)
            .padding(.horizontal, 12).padding(.top, 4)
            .overlay(alignment: .top) { Theme.line.frame(height: 0.5) }
        }
    }

    private var link: String {
        switch desk.trouble {
        case nil: connection.spokenName ?? connection.account.url.hostLabel
        case .offline: "Navi 不在线"
        default: "未连接"
        }
    }

    private func close() { withAnimation(Self.motion) { open = false } }
}
