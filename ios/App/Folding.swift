import SwiftUI

/// 一处能摊开的东西。开合都从 `toggle` 走：点下去的那一处留在原地；顶上那截已经滚出去的，收起后停在它的开头。
/// 摊开后会很长的，给收起的入口标上 `.pinned()`，它就一直在屏幕上。
struct Fold<Content: View>: View {
    @Binding var open: Bool
    /// 摊开后也不到一屏高：点开时伸到屏幕底下去的那截，往上带到整个看得见。
    var whole = false
    @ViewBuilder var content: (_ toggle: @escaping () -> Void) -> Content
    @Environment(FoldGround.self) private var ground
    @Environment(\.foldCeiling) private var ceiling
    @State private var top = FoldGround.Mark()
    @State private var end = FoldGround.Mark()

    var body: some View {
        content(toggle)
            .coordinateSpace(.fold)
            .onGeometryChange(for: FoldGround.Spot.self) { FoldGround.Spot($0, .top) } action: { ground.saw(top, at: $0) }
            .onGeometryChange(for: FoldGround.Spot.self) { FoldGround.Spot($0, .bottom) } action: { if whole { ground.saw(end, at: $0, of: open ? top : nil) } }
    }

    private func toggle() {
        ground.turn(top, at: open || whole ? max(top.spot.seen, ceiling) : top.spot.seen) { open.toggle() }
    }
}

extension CoordinateSpaceProtocol where Self == NamedCoordinateSpace {
    fileprivate static var fold: NamedCoordinateSpace { .named("fold") }
    fileprivate static var foldPage: NamedCoordinateSpace { .named("foldPage") }
}

extension EnvironmentValues {
    /// 屏幕顶在哪儿，从滚动区顶上留的空往下量：外面那层吸顶的头占掉多高，里面的停在它下面；留的空露出正文时是负的。
    @Entry var foldCeiling: CGFloat = 0
}

extension View {
    /// `Fold` 里收起的那个入口：这一处还有一截在屏幕上，它就停在屏幕顶（或者底），不出这一处的边。自己要有不透明的底。
    func pinned(to edge: VerticalEdge = .top) -> some View { modifier(Pinned(edge: edge)) }

    /// 标题那块收放时跟着它一起挪的，都走这一条，步子才齐。手机设了减少动效就直接换。
    func glides(with value: some Equatable, after delay: Double = 0, in duration: Double = 0.28) -> some View {
        modifier(Glides(value: value, delay: delay, duration: duration))
    }

    /// 装着 `Fold`、`GrowsAbove` 的滚动区。里面的内容整个标上 `.foldPage`。
    func holdsFolds(_ ground: FoldGround) -> some View { modifier(HoldsFolds(ground: ground)) }

    func foldPage(_ ground: FoldGround) -> some View { modifier(FoldPage(shift: ground.shift)) }
}

private struct FoldPage: ViewModifier {
    var shift: FoldGround.Shift?

    func body(content: Content) -> some View {
        content.coordinateSpace(.foldPage).visualEffect { [shift] view, me in
            guard let shift, let seen = me.bounds(of: .scrollView(axis: .vertical)), abs(seen.minY - shift.from) <= 1 else { return view.offset(y: 0) }
            return view.offset(y: -shift.by)
        }
    }
}

private struct Pinned: ViewModifier {
    var edge: VerticalEdge
    @Environment(\.foldCeiling) private var ceiling

    func body(content: Content) -> some View {
        content.visualEffect { [edge, ceiling] view, me in
            guard let whole = me.bounds(of: .fold), let seen = me.bounds(of: .scrollView(axis: .vertical)) else { return view.offset(y: 0) }
            return switch edge {
            case .top: view.offset(y: max(0, min(seen.minY + ceiling, whole.maxY - me.size.height)))
            case .bottom: view.offset(y: min(0, max(seen.maxY - me.size.height, whole.minY)))
            }
        }
        .glides(with: ceiling)
        .zIndex(1)
    }
}

/// 只让自己这一处动起来：正文要是也在同一个动画里，刚滚进来的行会跟着飘。
private struct Glides<Value: Equatable>: ViewModifier {
    var value: Value
    var delay: Double
    var duration: Double
    @Environment(\.accessibilityReduceMotion) private var still

    func body(content: Content) -> some View { content.animation(still ? nil : .snappy(duration: duration).delay(delay), value: value) }
}

/// 会自己变长的那一段内容。整个滚到屏幕上面以后，连高度带内容都停在那一刻，回到屏幕里、手也停稳了再换上最新的：看着底下的人
/// 不该被它推走。`loose` = 此刻没停着，高度改得动。
struct GrowsAbove<Items, Content: View>: View {
    var items: Items
    @ViewBuilder var content: (_ items: Items, _ loose: Bool) -> Content
    @Environment(FoldGround.self) private var ground
    @Environment(\.foldCeiling) private var ceiling
    @State private var kept: (items: Items, height: CGFloat)?
    @State private var gone = false
    @State private var end = FoldGround.Mark()

    private struct Shape: Equatable {
        var spot: FoldGround.Spot
        var height: CGFloat
        var gone: Bool
    }

    var body: some View {
        content(kept?.items ?? items, kept == nil)
            .frame(height: kept?.height, alignment: .top)
            .onGeometryChange(for: Shape.self) { [ceiling] in
                let spot = FoldGround.Spot($0, .bottom)
                return Shape(spot: spot, height: $0.size.height, gone: spot.seen < ceiling)
            } action: { shape in
                ground.saw(end, at: shape.spot)
                // 停到末尾外面的那一下，量到的不算数：马上会摆回来。
                guard !ground.beyond else { return }
                if gone != shape.gone { gone = shape.gone }
                if gone, kept == nil, shape.height > 0 { kept = (items, shape.height) }
            }
            // 滚出去又滚回来可能赶在同一帧里，光看在不在屏幕上等不到变化，会一直停在那一刻。
            .onChange(of: kept != nil && !gone && ground.still) {
                guard $1 else { return }
                kept = nil
                ground.loosen(end)
            }
    }
}

/// 滚动区停在哪儿，都归它管。布局一变（开合、上面变长）就摆回该停的地方，直到人自己滚走。
/// 看着没挪也要重下一次指令：系统滚完还会按最后一条指令再对一次位，那时布局已经变了的话，会被拉回旧地方。
@MainActor @Observable
final class FoldGround {
    /// 有一处开合过、还没再到底：内容变高变低都按住顶上，不跟着往下走。
    private(set) var held = false
    /// 手停稳了。
    private(set) var still = true
    /// 正要滚的这一下。
    fileprivate private(set) var shift: Shift?
    /// 存在 `HoldsFolds` 的 @State 里：放进这儿的话，系统滚一下就回写一次，回写又触发重画，绕成死圈。
    @ObservationIgnored fileprivate var position: Binding<ScrollPosition>?
    @ObservationIgnored private var aim: Aim? = .end
    /// 停到 `aim` 以后要做的那一下。
    @ObservationIgnored private var arrived: (() -> Void)?
    @ObservationIgnored private var seat = Seat()
    /// 刚才的末尾在哪儿。懒加载的行一重估高度，末尾就来回跳，按旧末尾下的那条指令会晚一步才到。
    @ObservationIgnored private var formerEnds: [(y: CGFloat, until: ContinuousClock.Instant)] = []
    fileprivate var beyond: Bool { seat.beyond }

    private enum Aim {
        case end
        case mark(Mark, at: CGFloat)
    }

    /// 内容先变，滚过去要等下一帧：还停在 `from` 的那一帧，整页先画在滚过去以后的样子，不闪。
    struct Shift: Equatable { var from: CGFloat; var by: CGFloat }

    /// 一处的边。滚一下就变一次，不拿它重画。
    final class Mark { fileprivate(set) var spot = Spot() }

    /// 在内容里的哪儿、在屏幕上的哪儿。两样同一次量出来，该滚到哪儿才算得准。
    struct Spot: Equatable {
        var page: CGFloat = 0
        var seen: CGFloat = 0

        init() {}
        init(_ view: GeometryProxy, _ edge: VerticalEdge) {
            let page = view.frame(in: .foldPage), seen = view.frame(in: .scrollView(axis: .vertical))
            self.page = edge == .top ? page.minY : page.maxY
            self.seen = edge == .top ? seen.minY : seen.maxY
        }
    }

    fileprivate struct Seat: Equatable {
        var y: CGFloat = 0
        var height: CGFloat = 0
        var room: CGFloat = 0
        /// 不满一屏的也算到底。
        var atEnd: Bool { height <= room + 1 || abs(y + room - height) <= 1 }
        /// 停到末尾外面去了：输入框上那排附件一收，可视区变高，系统照旧位置补对一次就会这样。
        var beyond: Bool { height > room + 1 && y - end > 1 }
        var end: CGFloat { height - room }

        init() {}
        init(_ view: ScrollGeometry) {
            y = view.contentOffset.y + view.contentInsets.top
            height = view.contentSize.height
            room = view.visibleRect.height - view.contentInsets.top - view.contentInsets.bottom
        }
    }

    /// 回到最新那句，接着跟。
    func toEnd() {
        held = false
        aim = .end
        arrived = nil
        position?.wrappedValue.scrollTo(edge: .bottom)
    }

    /// 把那一处摆到该停的高度，到了再开合。先开合的话，内容一下变短，屏幕停在末尾外面，懒加载的那些行一行都画不出来。
    fileprivate func turn(_ mark: Mark, at place: CGFloat, _ change: @escaping () -> Void) {
        held = true
        aim = .mark(mark, at: place)
        let turn = { [weak self] in
            withAnimation(nil, completionCriteria: .logicallyComplete, change) { self?.turned() }
        }
        guard abs(mark.spot.seen - place) > 1 else { arrived = nil; return turn() }
        arrived = turn
        go(mark, to: place)
    }

    /// 开合完还在底下的，照旧跟着走。
    private func turned() {
        if held, arrived == nil, seat.atEnd { toEnd() }
    }

    /// 定住的那一段要松开了：没有别的该停的地方，就让它的末尾停在原处。
    fileprivate func loosen(_ end: Mark) {
        guard aim == nil else { return }
        if seat.atEnd { toEnd() } else { aim = .mark(end, at: end.spot.seen) }
    }

    /// 刚点开的那一处（`top` 是它的头）还停在原地，底下伸到屏幕外了：改成把它的末尾停在屏幕底。
    fileprivate func saw(_ end: Mark, at spot: Spot, of top: Mark?) {
        saw(end, at: spot)
        guard let top, arrived == nil, seat.room > 0, spot.seen > seat.room + 1, case .mark(let aimed, _) = aim, aimed === top else { return }
        aim = .mark(end, at: seat.room)
        go(end, to: seat.room)
    }

    /// 屏幕上面的内容变高或变矮了这么多，跟着滚过去，看着的不动。有该停的地方的，自己会摆回去。
    func shift(by: CGFloat) {
        guard aim == nil else { return }
        shift = Shift(from: seat.y, by: by)
        position?.wrappedValue.scrollTo(y: seat.y + by)
    }

    fileprivate func saw(_ mark: Mark, at spot: Spot) {
        let laidOut = abs(spot.page - mark.spot.page) > 0.5
        mark.spot = spot
        guard case .mark(let aimed, let place) = aim, aimed === mark else { return }
        if laidOut { go(mark, to: place) } else if abs(spot.seen - place) > 1 { return letGo() }
        guard abs(spot.seen - place) <= 1, let next = arrived else { return }
        arrived = nil
        // 系统滚到位以后还排着一次对位，等它对完再开合：内容先变短的话，那一次会把屏幕拉到旧地方闪一下。
        DispatchQueue.main.async(execute: next)
    }

    fileprivate func saw(_ now: Seat) {
        let before = seat
        seat = now
        if let shift, abs(now.y - shift.from) > 1 { self.shift = nil }
        if held, arrived == nil, now.atEnd {
            // 人自己翻到底的，手还没停，不能下指令打断。
            if still { return toEnd() }
            held = false
        }
        if now.end != before.end { formerEnds = formerEnds.suffix(7) + [(before.end, .now + .milliseconds(500))] }
        guard case .end = aim else { return }
        if now.height != before.height || now.beyond || late(now.y) { toEnd() } else if !now.atEnd, now.room == before.room { letGo() }
    }

    /// 是刚才那条指令晚到了，不是人滚的。
    private func late(_ y: CGFloat) -> Bool {
        !seat.atEnd && formerEnds.contains { abs($0.y - y) <= 1 && $0.until > .now }
    }

    private func go(_ mark: Mark, to place: CGFloat) {
        position?.wrappedValue.scrollTo(y: mark.spot.page - place)
    }

    fileprivate func saw(_ phase: ScrollPhase) {
        if phase.isScrolling { letGo() }
        if still == phase.isScrolling { still = !phase.isScrolling }
    }

    /// 内容没变却挪了地方，是人滚的（点状态栏回顶不报滚动阶段），不往回摆。
    private func letGo() {
        aim = nil
        arrived = nil
    }
}

private struct HoldsFolds: ViewModifier {
    var ground: FoldGround
    @State private var position = ScrollPosition(edge: .bottom)

    func body(content: Content) -> some View {
        content
            .scrollPosition($position)
            // 打开就在最新那句；停在底下时跟着往下走，翻回去看的时候不打扰。
            .defaultScrollAnchor(.bottom)
            .defaultScrollAnchor(.top, for: .alignment)
            .defaultScrollAnchor(ground.held ? .top : .bottom, for: .sizeChanges)
            .onScrollGeometryChange(for: FoldGround.Seat.self, of: FoldGround.Seat.init) { ground.saw($1) }
            .onScrollPhaseChange { ground.saw($1) }
            .environment(ground)
            .onAppear { ground.position = $position }
    }
}
