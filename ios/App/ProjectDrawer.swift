import SwiftUI

/// 左边的抽屉：换项目、建项目、设置，和现在连着哪儿。点菜单键或者从左边缘拉出来，点空白或往回推收起。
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
            HStack {
                Text("项目").font(.caption.weight(.semibold)).foregroundStyle(Theme.faint)
                Spacer()
                Button { close(); newProject() } label: { Image(systemName: "plus").frame(width: 44, height: 44) }.accessibilityLabel("新建项目")
            }
            .padding(.leading, 24).padding(.trailing, 8).padding(.top, 8)
            ScrollView {
                VStack(spacing: 0) { ForEach(desk.projects) { project($0) } }.padding(.horizontal, 12)
            }
            Divider().overlay(Theme.line)
            HStack {
                Button { close(); model.path.append(.settings) } label: { Label("设置", systemImage: "gearshape").font(.subheadline.weight(.medium)).frame(minHeight: 44) }
                Spacer()
                Circle().fill(desk.trouble == nil && desk.loaded ? Theme.ok : Theme.faint).frame(width: 7, height: 7)
                Text(link).font(.caption).foregroundStyle(Theme.faint).lineLimit(1)
            }
            .padding(.horizontal, 16)
        }
    }

    private var link: String {
        switch desk.trouble {
        case nil: connection.account.url.hostLabel
        case .offline: "Navi 不在线"
        default: "未连接"
        }
    }

    private func project(_ project: Project) -> some View {
        let current = project.id == desk.projectId
        return Button { desk.projectId = project.id; close() } label: {
            Text(project.name).font(.callout.weight(current ? .semibold : .medium)).foregroundStyle(current ? Theme.ink : Theme.muted)
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, minHeight: 46, alignment: .leading)
                .padding(.horizontal, 12)
                .background(current ? Theme.selected : .clear, in: .rect(cornerRadius: 10))
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("切换到项目：\(project.name)")
        .accessibilityAddTraits(current ? .isSelected : [])
    }

    private func close() { withAnimation(Self.motion) { open = false } }
}
