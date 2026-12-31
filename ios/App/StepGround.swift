import SwiftUI

/// 点开的那几处步骤各有多高、看到了哪一步，认哪一次点开的。它们离屏幕远了会整个收走，再画出来得跟收走前一样。
@MainActor
final class StepSeats {
    final class Seat {
        var height: CGFloat?
        /// 人自己滑到的地方：第几步，离列表顶多远。没有的，没滑过，或者跟在最底下。
        fileprivate(set) var aim: (index: Int, below: CGFloat)?
    }
    private var seats: [Int: Seat] = [:]
    var screen: CGFloat = 0

    func seat(_ visit: Int) -> Seat {
        if let seat = seats[visit] { return seat }
        let seat = Seat()
        seats[visit] = seat
        return seat
    }

    /// 收起了的不留。
    func keep(_ visits: some Sequence<Int>) {
        let visits = Set(visits)
        seats = seats.filter { visits.contains($0.key) }
    }
}

/// 画着的这一块步骤停在哪儿：人滑到的那一步，或者跟着最新的一步。没画过的行系统先估一个高度，滚动位置、内容总高会跟着它自己来回变，
/// 都不能信：只有人滑动才改「看到了哪一步」，别的时候照着那一步量出来的位置摆回去。
@MainActor
final class StepGround {
    struct Place: Equatable {
        var y: CGFloat
        var room: CGFloat
        var whole: CGFloat
        init(_ view: ScrollGeometry) { (y, room, whole) = (view.contentOffset.y, view.containerSize.height, view.contentSize.height) }
    }
    /// 一步在内容里从哪儿到哪儿。
    struct Row: Equatable {
        var top: CGFloat
        var bottom: CGFloat
        init(_ view: GeometryProxy) { let me = view.frame(in: .steps); (top, bottom) = (me.minY, me.maxY) }
    }

    private let seat: StepSeats.Seat
    /// 从最近几步看起的，停在最底下就跟着最新的走。
    private let latest: Bool
    private var last: Int
    private var place: Place?
    /// 画出来过的，上一回量到的。收走又原样摆回来的不会再报一次，所以收走了也留着；作不作数看它此刻在不在 `shown` 里。
    private var known: [Int: Row] = [:]
    private var shown: Set<Int> = []
    private var dragging = false
    /// 连着摆了几回还没摆到。
    private var tries = 0

    init(seat: StepSeats.Seat, latest: Bool, last: Int) { (self.seat, self.latest, self.last) = (seat, latest, last) }

    // 下面几样变了各报一声，回来的是该滚到哪儿；不用动就是 nil。

    func laid(_ index: Int, _ row: Row) -> CGFloat? {
        known[index] = row
        shown.insert(index)
        return hold()
    }

    func appeared(_ index: Int) -> CGFloat? {
        shown.insert(index)
        return hold()
    }

    func gone(_ index: Int) { shown.remove(index) }

    func placed(_ now: Place) -> CGFloat? {
        place = now
        if dragging { look(); return nil }
        tries += 1
        return hold()
    }

    func turned(_ phase: ScrollPhase, _ now: Place) {
        place = now
        if phase != .idle { dragging = true }
        guard dragging else { return }
        look()
        dragging = phase != .idle
    }

    /// 后面多了几步。
    func grew(to last: Int) -> CGFloat? {
        self.last = last
        tries = 0
        return hold()
    }

    /// 前面接上了一截，每一步都挪了地方。
    func prepended(before start: Int) -> CGFloat? {
        if seat.aim == nil, !latest { seat.aim = (start, 0) }
        (known, shown) = ([:], [])
        tries = 0
        return hold()
    }

    /// 此刻画着的那些。
    private var rows: [Int: Row] { known.filter { shown.contains($0.key) } }
    private func row(_ index: Int) -> Row? { shown.contains(index) ? known[index] : nil }

    private func look() {
        guard let place else { return }
        tries = 0
        if latest, let end = row(last), place.y >= end.bottom - place.room - 1 { seat.aim = nil }
        else if let top = rows.filter({ $0.value.top >= place.y - 1 }).min(by: { $0.key < $1.key }) { seat.aim = (top.key, top.value.top - place.y) }
    }

    private func hold() -> CGFloat? {
        guard !dragging, tries < 30, let place else { return nil }
        let index: Int, y: CGFloat
        if let aim = seat.aim {
            index = min(aim.index, last)
            guard let row = row(index) ?? guess(index) else { return nil }
            y = row.top - aim.below
        } else if latest {
            index = last
            guard let row = row(index) ?? guess(index) else { return nil }
            y = row.bottom - place.room
        } else { return nil }
        // 总高会一时估矮，最后一步量到了就至少到它的底。
        let to = min(max(0, y), max(0, max(place.whole, row(last)?.bottom ?? 0) - place.room))
        if abs(to - place.y) > 0.5 { return to }
        if row(index) != nil { tries = 0 }
        return nil
    }

    /// 还没画出来的那一步大约在哪儿：从最近的一步按平均高度推过去，到了跟前它一画出来就准了。让系统自己滚到「第几步」不行，它按自己估的滚，
    /// 差十几步也算到了。
    private func guess(_ index: Int) -> Row? {
        let rows = rows
        guard let near = rows.min(by: { abs($0.key - index) < abs($1.key - index) }) else { return nil }
        let each = rows.values.reduce(0) { $0 + $1.bottom - $1.top } / CGFloat(rows.count)
        var row = near.value
        row.top += CGFloat(index - near.key) * each
        row.bottom = row.top + each
        return row
    }
}

extension CoordinateSpaceProtocol where Self == NamedCoordinateSpace {
    /// 步骤列表里装着的全部内容。
    static var steps: NamedCoordinateSpace { .named("steps") }
}
