import CoreGraphics

/// 任务页标题那一块什么时候收进顶栏、什么时候放开。用户的手把正文带离原处就收，往哪边都算；回到最顶上，或者点一下顶栏里的标题，才放开。
struct HeadRule {
    private(set) var folded = false
    /// 这一回手势带着正文走了多远。空的 = 现在动的不是手。
    private var travel: CGFloat?
    /// 到过最顶上，还没真正离开。
    private var nearTop = true
    private var seat = Seat(offset: 0, height: 0, room: 0)

    struct Seat: Equatable, Sendable {
        /// 拉过头、弹回来的那一段不算挪了地方。
        var y: CGFloat
        var height: CGFloat
        var room: CGFloat

        init(offset: CGFloat, height: CGFloat, room: CGFloat) {
            y = min(max(0, offset), max(0, height - room))
            self.height = height
            self.room = room
        }

        /// 总共滑得动多远。
        var range: CGFloat { max(0, height - room) }
    }

    /// 接着上一把惯性又滑的，算同一回。
    mutating func grab() { if travel == nil { travel = 0 } }

    /// 这一回停稳了。离顶上很近的留到这时候才定：半路就收的话，再往上一点到了顶又得放开，闪一下。
    mutating func rest() {
        if left { folded = true }
        letGo()
    }

    /// 手把正文带离原处了。只滑得动一点点的，按它滑得动的那点算。
    private var left: Bool { !nearTop && abs(travel ?? 0) >= min(8, seat.range / 2) }

    /// 接下来的滚动不是手带的，哪怕惯性还没停。
    mutating func letGo() { travel = nil }

    mutating func unfold() {
        letGo()
        folded = false
    }

    /// `head`：标题那一块有多高。
    mutating func saw(_ now: Seat, head: CGFloat) {
        let before = seat
        seat = now
        if now.y <= 0.5 {
            folded = false
            nearTop = true
            if travel != nil { travel = 0 }
            return
        }
        // 在顶上蹭一下不算离开，不然来回轻滑会一直闪。
        if now.y >= min(20, now.range / 2) { nearTop = false }
        // 内容或地方变了的那一下，挪了多少分不清是谁挪的，不算。
        guard !folded, let gone = travel, now.height == before.height, now.room == before.room else { return }
        travel = gone + now.y - before.y
        if left, now.y >= head { folded = true }
    }
}
