import SwiftUI

/// 任务页上的会话。只画屏幕附近的那几段，别的段留着量出来的高度：上下翻的时候谁多高都是定的。
///
/// 不用 `LazyVStack`：没画过的行它拿画过的去估，行高差得多时（大字号、小屏）来回翻几下，会卡死在它自己的布局里（iOS 26.5 实测）。
struct Talk: View {
    var stretches: [Stretch]
    var desk: Desk
    var live: Bool
    var steps: ProcessSteps
    var select: (String) -> Void
    var inspect: (StepPick) -> Void

    var body: some View {
        GrowsAbove(items: stretches) { stretches, loose in
            Stretches(stretches: stretches, desk: desk, live: live, loose: loose, steps: steps, select: select, inspect: inspect)
        }
    }
}

/// 一段此刻的样子。
@MainActor @Observable
private final class Slot {
    var height: CGFloat
    /// 高度是照现在的内容和字号量的。没量过的先占着 `height`，量出来再换。
    var measured: Bool
    var near: Bool
    /// 轮到它画出来量一下。
    var turn = false
    /// 开头在屏幕顶上面。
    @ObservationIgnored var above = false

    init(height: CGFloat, shown: Bool) { self.height = height; measured = shown; near = shown }

    var drawn: Bool { near || turn }
}

@MainActor @Observable
private final class Slots {
    /// 上面的段量出来和先占的差多少，先由最顶上这一截补着，屏幕里的不动；停稳了再收掉。
    var slack: CGFloat = 0
    /// 点开了的那几处系统记录。认记录自己，不跟着段走：前面的话一长，它会切到别的段里去。
    var opened: Set<String> = []
    /// 又有没量过的了。
    var round = 0
    @ObservationIgnored private var all: [String: Slot] = [:]

    /// 最末尾那两屏一上来就画，别的先占着地方。
    func slot(_ stretch: Stretch, scale: CGFloat, last: Bool) -> Slot {
        if let slot = all[stretch.id] { return slot }
        let slot = Slot(height: stretch.guess * pow(scale, 1.5), shown: last)
        all[stretch.id] = slot
        return slot
    }

    func changed(_ old: [Stretch], _ new: [Stretch]) {
        let old = Dictionary(old.map { ($0.id, $0) }, uniquingKeysWith: { $1 }), now = Set(new.map(\.id))
        all = all.filter { now.contains($0.key) }
        for stretch in new {
            if let slot = all[stretch.id], !slot.drawn, old[stretch.id]?.stands(as: stretch) != true { slot.measured = false }
        }
        round += 1
    }

    /// 这几行点开的步骤变了：没画着的那几段高度不作数了。
    func refilled(_ keys: Set<ProcessKey>, _ stretches: [Stretch]) {
        for stretch in stretches where stretch.lines.contains(where: { if case .process(let key, _) = $0.content { keys.contains(key) } else { false } }) {
            if let slot = all[stretch.id], !slot.drawn { slot.measured = false }
        }
        round += 1
    }

    func resized() {
        for slot in all.values where !slot.drawn { slot.measured = false }
        round += 1
    }

    /// 屏幕附近的画出来自然就量了，不用排。
    func next(_ stretches: [Stretch]) -> Slot? { stretches.reversed().lazy.compactMap { self.all[$0.id] }.first { !$0.measured && !$0.near } }

    func measure(_ slot: Slot, _ height: CGFloat) {
        if !slot.measured {
            if slot.above { slack += slot.height - height }
            slot.measured = true
        }
        if slot.height != height { slot.height = height }
    }
}

private struct Stretches: View {
    var stretches: [Stretch]
    var desk: Desk
    var live: Bool
    var loose: Bool
    var steps: ProcessSteps
    var select: (String) -> Void
    var inspect: (StepPick) -> Void
    @Environment(FoldGround.self) private var ground
    @Environment(\.foldCeiling) private var ceiling
    @Environment(\.mentions) private var mentions
    @Environment(\.dynamicTypeSize) private var size
    @Environment(\.legibilityWeight) private var weight
    @ScaledMetric(relativeTo: .callout) private var scale = 1.0
    @State private var slots = Slots()
    @State private var seats = StepSeats()
    @State private var above = false

    private struct Round: Equatable { var round: Int; var loose: Bool }

    var body: some View {
        @Bindable var slots = slots
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(stretches.enumerated()), id: \.element.id) { index, stretch in
                let slot = slots.slot(stretch, scale: scale, last: index >= stretches.count - 6)
                StretchView(stretch: stretch, slot: slot, opened: $slots.opened, desk: desk, live: live, steps: steps, seats: seats, select: select, inspect: inspect) { slots.measure(slot, $0) }
            }
        }
        .padding(.top, slots.slack)
        .onGeometryChange(for: Bool.self) { [ceiling] in $0.frame(in: .scrollView(axis: .vertical)).minY < ceiling } action: { above = $0 }
        .onChange(of: stretches) { slots.changed($0, $1) }
        .onChange(of: steps.opened) { old, new in
            slots.refilled(Set(old.keys).union(new.keys).filter { old[$0] != new[$0] }, stretches)
            seats.keep(new.values.map(\.visit))
        }
        .onChange(of: size) { slots.resized() }
        .onChange(of: weight) { slots.resized() }
        // 附件放在哪儿这会儿才问到：先前写成文件名的换成了图，高矮变了。
        .onChange(of: desk.uploads) { slots.resized() }
        // 提到的任务这会儿才问到叫什么，或者没了，也一样。
        .onChange(of: mentions?.strays.found.mapValues { $0?.displayTitle }) { slots.resized() }
        .task(id: Round(round: slots.round, loose: loose)) { await measureAll() }
    }

    /// 趁手停着，从最新的往回一段段量完。
    private func measureAll() async {
        while !Task.isCancelled {
            guard ground.still else { try? await Task.sleep(for: .milliseconds(100)); continue }
            guard let slot = slots.next(stretches) else { break }
            slot.turn = true
            try? await Task.sleep(for: .milliseconds(16))
            slot.turn = false
            if !above { settle() }
        }
        if !Task.isCancelled { settle() }
    }

    /// 顶上补的那一截收掉。它在屏幕上面的话，跟着往回滚同样多。
    private func settle() {
        guard loose, slots.slack != 0 else { return }
        if above { ground.shift(by: -slots.slack) }
        slots.slack = 0
    }
}

private struct StretchView: View {
    var stretch: Stretch
    var slot: Slot
    @Binding var opened: Set<String>
    var desk: Desk
    var live: Bool
    var steps: ProcessSteps
    var seats: StepSeats
    var select: (String) -> Void
    var inspect: (StepPick) -> Void
    var measure: (CGFloat) -> Void
    @Environment(\.foldCeiling) private var ceiling

    private enum Reach { case near, between, far }
    private struct Place: Equatable { var reach: Reach; var above: Bool }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if slot.drawn {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(stretch.lines) { line in
                        ConversationLineView(line: line, desk: desk, live: live, steps: steps, seats: seats, open: $opened.contains(line.id), select: select, inspect: inspect)
                    }
                }
                .environment(\.onlyMeasuring, !slot.near)
                .fixedSize(horizontal: false, vertical: true)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { measure($0) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .frame(height: slot.drawn && slot.measured ? nil : slot.height, alignment: .top)
        .onGeometryChange(for: Place.self) { [ceiling] view in
            let me = view.frame(in: .scrollView(axis: .vertical)), room = view.bounds(of: .scrollView(axis: .vertical))?.height ?? 0
            let away = max(-me.maxY, me.minY - room)
            return Place(reach: away < room ? .near : away < room * 2 ? .between : .far, above: me.minY < ceiling)
        } action: { place in
            slot.above = place.above
            // 一屏以内画，两屏以外才收：在边上来回挪不反复画。
            if place.reach == .near, !slot.near { slot.near = true } else if place.reach == .far, slot.near { slot.near = false }
        }
    }
}

extension Binding where Value == Set<String> {
    fileprivate func contains(_ id: String) -> Binding<Bool> {
        Binding<Bool> { wrappedValue.contains(id) } set: { if $0 { wrappedValue.insert(id) } else { wrappedValue.remove(id) } }
    }
}
