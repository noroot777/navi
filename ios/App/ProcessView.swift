import SwiftUI

/// 正文中间的一行执行过程：收着是一句话，点开一步一行。
struct ProcessLineView: View {
    var key: ProcessKey
    var line: ProcessOutline.Line
    /// 任务还在跑。停了以后没收好尾的那一行不再动。
    var live: Bool
    var steps: ProcessSteps
    var seats: StepSeats
    var select: (String) -> Void
    var inspect: (StepPick) -> Void

    private var opened: ProcessSteps.Opened? { steps.opened[key] }
    private var running: Bool { live && line.live }

    var body: some View {
        Fold(open: Binding { opened != nil } set: { _ in steps.toggle(key, latest: line.id == "now" && live) }, whole: true) { toggle in
            VStack(alignment: .leading, spacing: 0) {
                Button(action: toggle) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).foregroundStyle(Theme.faint)
                            .rotationEffect(.degrees(opened == nil ? 0 : 90))
                        Text(line.text).font(.footnote).foregroundStyle(line.tone.color).multilineTextAlignment(.leading)
                            // 等上游回话时没有东西在动。
                            .shimmering(running && line.tone != .notice)
                    }
                    .frame(maxWidth: .infinity, minHeight: 36, alignment: .leading)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(line.text)
                .accessibilityValue(opened == nil ? "已收起" : "已展开")
                .accessibilityIdentifier("process")
                .background(Theme.background)
                .pinned()
                if let opened { StepList(key: key, opened: opened, steps: steps, seats: seats, select: select, inspect: inspect) }
            }
        }
        .padding(.bottom, 8)
    }
}

/// 等它开口的那一段：在想、正在写什么。
struct ThinkingLine: View {
    var text: String
    var body: some View {
        Text(text).font(.footnote).foregroundStyle(Theme.muted).shimmering()
            .frame(maxWidth: .infinity, minHeight: 36, alignment: .leading).padding(.top, 12)
    }
}

/// 计划书的头一行，正文跟在后面。
struct PlanHead: View {
    var body: some View {
        Label("计划", systemImage: "lightbulb").font(.footnote.weight(.medium)).foregroundStyle(Theme.muted)
            .padding(.top, 4).padding(.bottom, 10).accessibilityAddTraits(.isHeader)
    }
}

/// 点开的是哪一步。
struct StepPick: Identifiable {
    var key: ProcessKey
    /// 那一行的号。
    var row: String
    var step: ProcessStep
    var id: String { "\(key.turn)/\(key.line)/\(row)" }
}

/// 一步步。最多占半屏，多出来的在里面滑：收起的入口一直在手边，底下的正文也不会被推远。
private struct StepList: View {
    var key: ProcessKey
    var opened: ProcessSteps.Opened
    var steps: ProcessSteps
    var seats: StepSeats
    var select: (String) -> Void
    var inspect: (StepPick) -> Void
    @State private var position: ScrollPosition
    @State private var ground: StepGround
    /// 里面一共多高，外面那一屏多高。
    @State private var height: CGFloat?
    @State private var screen: CGFloat

    init(key: ProcessKey, opened: ProcessSteps.Opened, steps: ProcessSteps, seats: StepSeats, select: @escaping (String) -> Void, inspect: @escaping (StepPick) -> Void) {
        (self.key, self.opened, self.steps, self.seats, self.select, self.inspect) = (key, opened, steps, seats, select, inspect)
        let seat = seats.seat(opened.visit)
        _position = State(initialValue: seat.aim.map { ScrollPosition(id: $0.index, anchor: .top) } ?? ScrollPosition())
        _ground = State(initialValue: StepGround(seat: seat, latest: opened.latest, last: opened.end - 1))
        _height = State(initialValue: seat.height)
        _screen = State(initialValue: seats.screen)
    }

    private var most: CGFloat { max(240, screen * 0.5) }

    var body: some View {
        Group {
            if opened.loaded { list }
            else if opened.problem == nil { ProgressView().frame(maxWidth: .infinity, minHeight: 44) }
            if let problem = opened.problem {
                HStack(spacing: 12) {
                    Text("没取到：\(problem)").font(.footnote).foregroundStyle(Theme.danger)
                    Button("再试一次") { Task { await steps.retry(key) } }.font(.footnote.weight(.medium)).frame(minHeight: 44)
                }
            }
        }
        // 头一页是画出来以后才到的，列表那时候还没有。
        .onChange(of: opened.end) { go(ground.grew(to: $1 - 1)) }
        .padding(.leading, 12)
        .overlay(alignment: .leading) { Rectangle().fill(Theme.line).frame(width: 1).padding(.leading, 4) }
        .onGeometryChange(for: CGFloat.self) { $0.bounds(of: .scrollView(axis: .vertical))?.height ?? 0 } action: { screen = $0; seats.screen = $0 }
    }

    private var list: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if opened.start > 0 { earlier }
                ForEach(Array(opened.rows.enumerated()), id: \.offset) { offset, row in
                    let index = opened.start + offset
                    line(row).id(index)
                        .onGeometryChange(for: StepGround.Row.self, of: StepGround.Row.init) { go(ground.laid(index, $0)) }
                        .onAppear { go(ground.appeared(index)) }
                        .onDisappear { ground.gone(index) }
                        .onAppear { if index == opened.end - 1, opened.end < opened.total { Task { await steps.more(key) } } }
                }
                if opened.end < opened.total { ProgressView().frame(maxWidth: .infinity, minHeight: 44) }
            }
            // 给滚动条让出地方。
            .padding(.trailing, 10)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0; seats.seat(opened.visit).height = $0 }
            .coordinateSpace(.steps)
        }
        .scrollPosition($position)
        .onScrollGeometryChange(for: StepGround.Place.self, of: StepGround.Place.init) { go(ground.placed($1)) }
        .onScrollPhaseChange { _, phase, view in ground.turned(phase, StepGround.Place(view.geometry)) }
        .onChange(of: opened.start) { if $1 < $0 { go(ground.prepended(before: $0)) } }
        .defaultScrollAnchor(opened.latest ? .bottom : .top, for: .initialOffset)
        .scrollDisabled((height ?? 0) <= most)
        .frame(height: min(height ?? CGFloat(opened.rows.count) * 34, most))
        .accessibilityIdentifier("steps")
    }

    private func go(_ y: CGFloat?) { if let y { position.scrollTo(y: y) } }

    private var earlier: some View {
        Button("更早的 \(opened.start) 步") { Task { await steps.earlier(key) } }
            .font(.footnote.weight(.medium)).foregroundStyle(Theme.muted).frame(minHeight: 44)
    }

    @ViewBuilder private func line(_ row: ProcessRow) -> some View {
        switch row.content {
        case .step(let step) where step.more:
            Button { inspect(StepPick(key: key, row: row.id, step: step)) } label: { StepRow(step: step) }.buttonStyle(.plain)
        case .step(let step): StepRow(step: step)
        case .prose(let blocks, let source):
            MarkdownView(blocks: blocks).padding(.vertical, 8)
                .contentShape(.rect)
                .onLongPressGesture { select(source) }
                .accessibilityAction(named: "选择文字") { select(source) }
        }
    }
}

/// 一步：图标 + 动词 + 对象 + 行尾淡字。还有话的，全文点开看。
private struct StepRow: View {
    var step: ProcessStep
    @ScaledMetric(relativeTo: .footnote) private var icon: CGFloat = 16

    private var color: Color { step.icon == .error ? Theme.danger : step.icon == .notice ? Theme.warn : Theme.muted }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: step.icon.symbol).font(.caption).foregroundStyle(color == Theme.muted ? Theme.faint : color).frame(width: icon).accessibilityHidden(true)
            words.font(.footnote).foregroundStyle(color).multilineTextAlignment(.leading).lineLimit(step.more ? 2 : nil)
            if step.more {
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.caption2).foregroundStyle(Theme.faint).accessibilityHidden(true)
            }
        }
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, minHeight: 34, alignment: .leading)
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }

    private var words: Text {
        let object = step.mono ? Text(step.object).font(.footnote.monospaced()) : Text(step.object)
        return Text("\(Text(step.verb))\(step.object.isEmpty ? "" : " ")\(object)\(Text(step.tail.isEmpty ? "" : "  \(step.tail)").foregroundStyle(Theme.faint))")
    }
}

/// 一步的「字段 值」和原始参数，能选能拷。
struct StepSheet: View {
    var pick: StepPick
    var load: () async throws -> ProcessDetail
    @State private var detail: ProcessDetail?
    @State private var problem: String?

    var body: some View {
        TextSheet(title: pick.step.verb, text: detail.map(Self.page) ?? NSAttributedString(), copying: "拷贝", copy: detail.map(Self.main))
            .overlay {
                if let problem {
                    VStack(spacing: 8) {
                        Problem(text: "没取到：\(problem)")
                        Button("再试一次") { Task { await take() } }.fontWeight(.medium).frame(minHeight: 44)
                    }
                    .padding(24)
                } else if detail == nil { ProgressView() }
            }
            .task { await take() }
    }

    private func take() async {
        problem = nil
        do { detail = try await load() } catch { if !Task.isCancelled { problem = error.said } }
    }

    /// 拷走的是要用的那份：命令就是命令本身，说不出字段的是原文。
    private static func main(_ detail: ProcessDetail) -> String {
        let values = detail.fields.compactMap(\.last)
        return values.isEmpty ? detail.raw ?? "" : values.joined(separator: "\n\n")
    }

    private static func page(_ detail: ProcessDetail) -> NSAttributedString {
        let page = NSMutableAttributedString()
        func add(_ text: String, _ font: UIFont, _ color: Color, above: CGFloat = 0) {
            let style = NSMutableParagraphStyle()
            style.lineSpacing = 3
            style.paragraphSpacingBefore = above
            page.append(NSAttributedString(string: "\(page.length > 0 ? "\n" : "")\(text)", attributes: [.font: font, .foregroundColor: UIColor(color), .paragraphStyle: style]))
        }
        let label = UIFont.preferredFont(forTextStyle: .caption1)
        let mono = UIFontMetrics(forTextStyle: .footnote).scaledFont(for: .monospacedSystemFont(ofSize: 13, weight: .regular))
        for field in detail.fields where field.count == 2 {
            add(field[0], label, Theme.faint, above: 18)
            add(field[1], mono, Theme.ink)
        }
        if let raw = detail.raw, !raw.isEmpty {
            if detail.fields.isEmpty { add(raw, .preferredFont(forTextStyle: .callout), Theme.ink) }
            else {
                add("原始参数", label, Theme.faint, above: 18)
                add(raw, mono, Theme.muted)
            }
        }
        return page
    }
}

extension ProcessOutline.Tone {
    var color: Color {
        switch self {
        case .error: Theme.danger
        case .notice: Theme.warn
        case .plain: Theme.muted
        }
    }
}

extension ProcessStep.Icon {
    /// 同电脑上那一套图形（web/src/components/ExecutionTrace.tsx）。
    var symbol: String {
        switch self {
        case .error: "xmark"
        case .notice: "exclamationmark.circle.fill"
        case .compaction: "arrow.down.and.line.horizontal.and.arrow.up"
        case .thinking: "lightbulb"
        case .read: "doc"
        case .search: "magnifyingglass"
        case .edit: "pencil"
        case .run: "terminal"
        case .web: "globe"
        case .dispatch: "person.2"
        case .wait: "waveform.path.ecg"
        case .todo: "checklist"
        case .other: "powerplug"
        }
    }
}

extension View {
    /// 正在做的那一句，字上慢慢扫过一道光；手机设了减少动效就停着。
    func shimmering(_ on: Bool = true) -> some View { modifier(Shimmering(on: on)) }
}

private struct Shimmering: ViewModifier {
    var on: Bool
    @Environment(\.accessibilityReduceMotion) private var still

    func body(content: Content) -> some View {
        if on && !still {
            content.phaseAnimator([1.0, 0.45]) { text, beat in text.opacity(beat) } animation: { _ in .easeInOut(duration: 0.9) }
        } else { content }
    }
}
