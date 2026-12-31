import SwiftUI

/// 抽屉里的 Bot 和项目。项目一行一个：头像、名字、轮到你的几条。在跑的那颗点落在头像角上，跟电脑上 Bot 头像的画法一样。
/// 好些天没动的收在最底下那一组里。
struct ProjectRows: View {
    var desk: Desk
    /// 传绑定不传闭包：闭包没法比，抽屉每拖一帧这里就得跟着重算一遍。
    @Binding var drawer: Bool
    /// 摆在外面的那个「正看着的」。换项目时晚一步跟上：等抽屉收完，免得刚点的那一行在手底下挪走。
    @State private var kept: String?
    @State private var open = false
    private static let fold = "fold"

    var body: some View {
        let board = ProjectBoard(desk.projects, desk.tasks, keeping: kept ?? desk.projectId)
        ScrollViewReader { scroller in
            ScrollView {
                VStack(spacing: 2) {
                    BotRows(desk: desk, drawer: $drawer)
                    ForEach(board.loose) { row($0, board) }
                    if !board.quiet.isEmpty {
                        QuietFold(desk: desk, projects: board.quiet, signal: board.quietSignal, open: $open) {
                            // 它多半在屏幕底边，不滚上来就看不见展开了什么。
                            withAnimation(.snappy(duration: 0.26)) { scroller.scrollTo(Self.fold, anchor: .top) }
                        }
                        .id(Self.fold)
                        if open { ForEach(board.quiet) { row($0, board) } }
                    }
                }
                .padding(.horizontal, 12).padding(.vertical, 4)
            }
        }
        .task(id: desk.projectId) {
            if kept != nil { try? await Task.sleep(for: .milliseconds(400)) }
            if !Task.isCancelled { kept = desk.projectId }
        }
    }

    private func row(_ project: Project, _ board: ProjectBoard) -> some View {
        ProjectRow(desk: desk, project: project, signal: board.signal(project), current: project.id == desk.projectId) {
            desk.projectId = project.id
            withAnimation(ProjectDrawer.motion) { drawer = false }
        }
    }
}

private struct ProjectRow: View {
    var desk: Desk
    var project: Project
    var signal: ProjectBoard.Signal?
    var current: Bool
    var choose: () -> Void

    var body: some View {
        Button(action: choose) {
            ProjectLine(title: Text(project.name).fontWeight(current ? .semibold : .regular), signal: signal, ground: current ? Theme.selected : Theme.panel) {
                ProjectAvatarView(project: project, desk: desk, size: AvatarArt.side)
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("切换到项目：\(project.name)")
        .accessibilityValue(signal?.spoken ?? "")
        .accessibilityAddTraits(current ? .isSelected : [])
    }
}

/// 一行的骨架：图标一列、字一列、数字靠右。项目、收起的那一组、设置都在这几条线上。
struct ProjectLine<Icon: View>: View {
    var title: Text
    var signal: ProjectBoard.Signal?
    var ground = Theme.panel
    @ViewBuilder var icon: Icon
    @Environment(\.dynamicTypeSize) private var type

    var body: some View {
        HStack(spacing: 12) {
            icon.frame(width: AvatarArt.side, height: AvatarArt.side)
                .overlay(alignment: .bottomTrailing) {
                    // 一圈底色把点从头像上隔开。
                    if let moving = signal?.moving { StatusDot(mark: moving).padding(2.5).background(ground, in: .circle).offset(x: 3, y: 3) }
                }
            title.font(.callout).foregroundStyle(Theme.ink).lineLimit(type.isAccessibilitySize ? nil : 2).multilineTextAlignment(.leading)
            Spacer(minLength: 0)
            if let signal, signal.waiting > 0 { WaitingCount(signal: signal) }
        }
        .padding(.horizontal, 8).padding(.vertical, 5)
        .frame(maxWidth: .infinity, minHeight: 44)
        .background(ground, in: .rect(cornerRadius: 12))
        .contentShape(.rect(cornerRadius: 12))
    }
}

/// 轮到你的几条。颜色说里面最急的那一种，同 `StatusDot`：等你说话是琥珀，出事了是红，只是等验收就安安静静的。
struct WaitingCount: View {
    var signal: ProjectBoard.Signal

    var body: some View {
        Text("\(signal.waiting)").font(.footnote.weight(.semibold)).monospacedDigit()
            .foregroundStyle(signal.tone == .ask ? Theme.warn : signal.tone == .bad ? Theme.danger : Theme.unaccepted)
            .padding(.trailing, 4)
    }
}

/// 收起来的那一组：合着是四枚叠成一格的小头像，开着是收起键，同电脑窄栏的文件夹。
struct QuietFold: View {
    var desk: Desk
    var projects: [Project]
    var signal: ProjectBoard.Signal?
    @Binding var open: Bool
    /// 几行都排到位了。早一步去滚，滚动区还不认得新内容有多高，滚不动。
    var opened: () -> Void = {}

    var body: some View {
        Button(action: toggle) {
            ProjectLine(title: Text("另外 \(projects.count) 个超过 \(ProjectBoard.quietAfterDays) 天没动").font(.subheadline).foregroundStyle(Theme.muted), signal: open ? nil : signal) { folder }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("另外 \(projects.count) 个超过 \(ProjectBoard.quietAfterDays) 天没动的项目")
        .accessibilityValue([open ? "已展开" : "已收起", open ? nil : signal?.spoken].compactMap { $0 }.joined(separator: "，"))
    }

    private func toggle() {
        if open { return withAnimation(.snappy(duration: 0.26)) { open = false } }
        withAnimation(nil, completionCriteria: .logicallyComplete) { open = true } completion: { opened() }
    }

    @ViewBuilder private var folder: some View {
        if open {
            Image(systemName: "chevron.up").font(.footnote.weight(.semibold)).foregroundStyle(Theme.muted)
        } else {
            LazyVGrid(columns: [GridItem(.fixed(12), spacing: 3), GridItem(.fixed(12))], alignment: .leading, spacing: 3) {
                ForEach(projects.prefix(4)) { ProjectAvatarView(project: $0, desk: desk, size: 12) }
            }
            .frame(width: 27)
            .frame(width: AvatarArt.side, height: AvatarArt.side)
            .background(Theme.raised, in: .rect(cornerRadius: 10))
        }
    }
}
