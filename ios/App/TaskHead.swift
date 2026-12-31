import SwiftUI

/// 任务页标题那一块收没收进顶栏。滚动区顶上给它留的空一直不变，收起来只是滑开、露出底下的字：
/// 改留白的话正文会跟着挪，惯性也会断。滑到最顶上时，留的空正好又放得下它。
@MainActor @Observable
final class HeadFold {
    private(set) var folded = false
    fileprivate var height: CGFloat = 0
    /// 收起后多露出来的那一截。底边那条线不收，留着跟顶栏分界。
    var lift: CGFloat { folded ? max(0, height - 1) : 0 }

    /// 滚一下就变一次，不拿它重画。
    @ObservationIgnored private var rule = HeadRule() {
        didSet { if folded != rule.folded { folded = rule.folded } }
    }

    func unfold() { rule.unfold() }
    func letGo() { rule.letGo() }

    fileprivate func saw(_ phase: ScrollPhase) {
        switch phase {
        case .interacting: rule.grab()
        case .idle: rule.rest()
        case .animating: rule.letGo()
        case .tracking, .decelerating: break
        @unknown default: break
        }
    }

    fileprivate func saw(_ seat: HeadRule.Seat) { rule.saw(seat, head: height) }
}

private extension HeadRule.Seat {
    init(_ view: ScrollGeometry) {
        self.init(offset: view.contentOffset.y + view.contentInsets.top, height: view.contentSize.height,
                  room: view.visibleRect.height - view.contentInsets.top - view.contentInsets.bottom)
    }
}

extension View {
    /// 正文的滚动区：手一滑就收，回到最顶上放开。
    func foldsHead(_ fold: HeadFold) -> some View {
        environment(\.foldCeiling, -fold.lift)
            .onScrollPhaseChange { fold.saw($1) }
            .onScrollGeometryChange(for: HeadRule.Seat.self, of: { HeadRule.Seat($0) }) { fold.saw($1) }
    }
}

/// 此刻能按的那一个动作。标题旁边是带字的，收进顶栏是图标。
struct MoveKey: View {
    var task: TaskItem
    var model: TaskModel
    var busy: Bool
    var stopping: Bool
    var compact = false
    var make: (TaskItem.Move) -> Void

    /// 点不动的那几种（等答复、已完成）导航栏里已经说了，不摆一颗灰键。
    /// 刚说的那句它还没接走，这会儿的「继续」是多余的。
    var move: TaskItem.Move? { task.move.flatMap { $0 == .stop || model.echo == nil ? $0 : nil } }

    var body: some View {
        if let move {
            Group {
                if compact { Button(move.label, systemImage: icon(move)) { make(move) } }
                else { Button(move.label) { make(move) }.buttonStyle(SolidButton(prominent: move != .stop, wide: false)) }
            }
            .disabled(move == .stop ? stopping : busy)
        }
    }

    private func icon(_ move: TaskItem.Move) -> String {
        switch move {
        case .run: "play.fill"
        case .retry: "arrow.clockwise"
        case .stop: "stop.fill"
        }
    }
}

/// 顶栏底下：断线那一句，再是标题、谁在做、能按的动作。
struct TaskHead<Banner: View, Key: View>: View {
    var desk: Desk
    var task: TaskItem
    var fold: HeadFold
    @ViewBuilder var banner: Banner
    @ViewBuilder var key: Key

    var body: some View {
        VStack(spacing: 0) {
            // 连着顶栏一起铺底，标题从它后面收上去。
            VStack(spacing: 0) { banner }.frame(maxWidth: .infinity).background(Theme.background).zIndex(1)
            title
                .opacity(fold.folded ? 0 : 1)
                .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
                .background(Theme.background, ignoresSafeAreaEdges: [])
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { fold.height = $0 }
                .offset(y: -fold.lift)
                .glides(with: fold.folded)
                .allowsHitTesting(!fold.folded)
                .accessibilityHidden(fold.folded)
        }
    }

    private var title: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                ParentLink(desk: desk, task: task)
                if let bot = task.dispatchedByBot { BotLink(desk: desk, source: bot) }
                Text(task.displayTitle).font(.headline).lineLimit(2).accessibilityAddTraits(.isHeader)
                TimelineView(.everyMinute) { clock in
                    let parts = [task.executorLabel ?? task.agentType ?? "", Instant.ago(task.updatedAt, now: clock.date)] + task.labels.map { "#\($0)" }
                    Text(parts.filter { !$0.isEmpty }.joined(separator: " · ")).font(.caption).foregroundStyle(Theme.faint).lineLimit(1)
                }
            }
            Spacer(minLength: 0)
            SubtasksLink(desk: desk, task: task)
            key
        }
        .padding(.horizontal, 16).padding(.top, 8).padding(.bottom, 12)
    }
}

/// 顶栏中间：平时是状态；标题收进来以后标题在上、状态缩成一行小字，点一下放开。
/// 两样一直都摆着，只挪、只缩：大小一变，系统会把它整个重摆一次，动到一半横着跳。
struct TaskBarTitle: View {
    var task: TaskItem
    var line: StatusLine
    var fold: HeadFold

    var body: some View {
        Button { fold.unfold() } label: {
            ZStack {
                Text(task.displayTitle).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.ink)
                    .opacity(fold.folded ? 1 : 0)
                    .visualEffect { [folded = fold.folded] in $0.offset(y: $1.size.height * (folded ? -0.42 : -0.15)) }
                    // 等状态让开了再出来，不叠在一起。
                    .glides(with: fold.folded, after: fold.folded ? 0.1 : 0, in: fold.folded ? 0.24 : 0.12)
                    .accessibilityHidden(!fold.folded)
                HStack(spacing: 7) {
                    if let mark = line.mark, mark != .pending { StatusDot(mark: mark) }
                    StatusWords(words: line.words).font(.subheadline.weight(.medium))
                }
                .scaleEffect(fold.folded ? 0.75 : 1)
                .visualEffect { [folded = fold.folded] in $0.offset(y: folded ? $1.size.height * 0.5 : 0) }
                .glides(with: fold.folded)
            }
            .lineLimit(1)
            .frame(minHeight: 40)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .dynamicTypeSize(...DynamicTypeSize.xxLarge)
        .allowsHitTesting(fold.folded)
        .accessibilityElement(children: .combine)
        .accessibilityRemoveTraits(fold.folded ? [] : .isButton)
        .accessibilityHint(fold.folded ? "展开标题" : "")
    }
}
