import SwiftUI

/// 一处能摊开的东西。开合都从 `toggle` 走：点下去的那一处留在原地；顶上那截已经滚出去的，收起后停在它的开头。
/// 摊开后会很长的，给收起的入口标上 `.pinned()`，它就一直在屏幕上。
struct Fold<Content: View>: View {
    @Binding var open: Bool
    @ViewBuilder var content: (_ toggle: @escaping () -> Void) -> Content
    @Environment(FoldGround.self) private var ground
    @Environment(\.foldCeiling) private var ceiling
    @State private var place = Place()

    /// 滚一下就变一次，不拿它重画。
    private final class Place {
        var top: CGFloat = 0
        var closing = false
    }

    var body: some View {
        content(toggle)
            .coordinateSpace(.fold)
            .onGeometryChange(for: CGFloat.self) { $0.frame(in: .scrollView(axis: .vertical)).minY } action: { top in
                place.top = top
                if place.closing, top >= ceiling - 1 { turn() }
            }
    }

    /// 顶上那截滚出去了的，先回到开头，到了再收。反过来的话，内容一下变短，屏幕停在末尾外面，懒加载的那些行一行都画不出来。
    private func toggle() {
        guard open, place.top < ceiling - 1 else { return turn() }
        place.closing = true
        ground.move(place.top - ceiling)
    }

    private func turn() {
        place.closing = false
        ground.hold()
        open.toggle()
    }
}

extension CoordinateSpaceProtocol where Self == NamedCoordinateSpace {
    fileprivate static var fold: NamedCoordinateSpace { .named("fold") }
}

extension EnvironmentValues {
    /// 外面那层吸顶的头占掉多高，里面的停在它下面。
    @Entry var foldCeiling: CGFloat = 0
}

extension View {
    /// `Fold` 里收起的那个入口：这一处还有一截在屏幕上，它就停在屏幕顶（或者底），不出这一处的边。自己要有不透明的底。
    func pinned(to edge: VerticalEdge = .top) -> some View { modifier(Pinned(edge: edge)) }

    /// 会自己变高的那一段：它整个在屏幕上面时，看着底下的人不该被它推走。
    func growsAbove() -> some View { modifier(GrowsAbove()) }

    /// 装着上面这几样的滚动区。
    func holdsFolds(_ scroll: Binding<ScrollPosition>) -> some View { modifier(HoldsFolds(ground: FoldGround(scroll))) }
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
        .zIndex(1)
    }
}

/// 整个滚出屏幕顶以后把它占的高度定住，里面按末尾对齐：它怎么长、懒加载的行怎么重新估高，都推不动底下的东西。翻回来、手停稳了
/// 才松开。
private struct GrowsAbove: ViewModifier {
    @Environment(FoldGround.self) private var ground
    @State private var fixed: CGFloat?
    @State private var gone = false
    @State private var real = Real()

    private final class Real { var height: CGFloat = 0 }

    func body(content: Content) -> some View {
        content
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { [real] in real.height = $0 }
            .frame(height: fixed, alignment: .bottom)
            .onGeometryChange(for: CGFloat.self) { $0.frame(in: .scrollView(axis: .vertical)).maxY } action: { end in
                ground.settle(end)
                if gone != (end < 0) { gone = end < 0 }
            }
            .onChange(of: gone && fixed == nil) { if $1 { fixed = real.height } }
            .onChange(of: !gone && ground.still) {
                guard $1, fixed != nil else { return }
                fixed = nil
                ground.keepEnd()
            }
    }
}

/// 滚动区此刻在哪儿、归谁管。
@MainActor @Observable
private final class FoldGround {
    /// 有一处刚开合过：内容变高变低都按住顶上，不跟着往下走。
    private(set) var held = false
    /// 手停稳了。
    private(set) var still = true
    @ObservationIgnored private var y: CGFloat = 0
    @ObservationIgnored private var atEnd = true
    /// `growsAbove` 那一段的末尾在屏幕的哪儿；`kept` = 刚松开，人再动手之前它就该在这儿。
    @ObservationIgnored private var end: CGFloat = 0
    @ObservationIgnored private var kept: CGFloat?
    @ObservationIgnored private let scroll: Binding<ScrollPosition>

    init(_ scroll: Binding<ScrollPosition>) { self.scroll = scroll }

    struct Seat: Equatable {
        var y: CGFloat
        var height: CGFloat
        var atEnd: Bool

        init(_ view: ScrollGeometry) {
            y = view.contentOffset.y + view.contentInsets.top
            height = view.contentSize.height
            atEnd = abs(view.visibleRect.maxY - view.contentInsets.bottom - height) <= 1
        }
    }

    func take(_ seat: Seat) {
        y = seat.y
        atEnd = seat.atEnd
        // 又到了底，接着跟。
        if held, atEnd { held = false }
    }

    func take(_ phase: ScrollPhase) {
        if phase.isScrolling { kept = nil }
        if still == phase.isScrolling { still = !phase.isScrolling }
    }

    func hold() {
        kept = nil
        held = true
    }

    func move(_ by: CGFloat) { scroll.wrappedValue.scrollTo(y: y + by) }

    /// 正停在底下就还停在底下，不然就让那一段的末尾停在原处。
    func keepEnd() {
        if atEnd { scroll.wrappedValue.scrollTo(edge: .bottom) } else { kept = end }
    }

    /// 懒加载的行刚放开时要重新估几次高，每次都摆回去。人点了「回到最新」就不摆了。
    func settle(_ now: CGFloat) {
        end = now
        if scroll.wrappedValue.edge != nil { kept = nil }
        if let kept, abs(now - kept) > 0.5 { move(now - kept) }
    }
}

/// 停在底下的滚动区，内容一变高就跟着往下走。人自己摊开的不能跟：从开合那一下起改成按住顶上，等又到了底才接着跟。
private struct HoldsFolds: ViewModifier {
    @State var ground: FoldGround

    func body(content: Content) -> some View {
        content
            .defaultScrollAnchor(ground.held ? .top : .bottom, for: .sizeChanges)
            .onScrollGeometryChange(for: FoldGround.Seat.self, of: FoldGround.Seat.init) { ground.take($1) }
            .onScrollPhaseChange { ground.take($1) }
            .environment(ground)
    }
}
