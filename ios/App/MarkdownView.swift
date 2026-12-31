import SwiftUI

/// 一串 Markdown 块。
struct MarkdownView: View {
    var blocks: [Markdown.Block]

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { BlockView(block: $0.element) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct BlockView: View {
    var block: Markdown.Block

    var body: some View {
        switch block {
        case .heading(let level, let text):
            Prose(text).font(level == 1 ? .title3.weight(.semibold) : level == 2 ? .headline : .callout.weight(.semibold))
                .padding(.top, level < 3 ? 6 : 2)
                .accessibilityAddTraits(.isHeader)
        case .paragraph(let text): Prose(text).font(.callout).lineSpacing(5)
        case .code(let text):
            ScrollView(.horizontal) { Text(text).font(.footnote.monospaced()).lineSpacing(3).padding(12) }
                .scrollIndicators(.hidden)
                .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
                .background(Theme.raised, in: .rect(cornerRadius: 10))
        case .list(let items):
            VStack(alignment: .leading, spacing: 9) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(item.marker).font(.callout).monospacedDigit().foregroundStyle(Theme.muted)
                        MarkdownView(blocks: item.blocks)
                    }
                }
            }
        case .quote(let blocks):
            MarkdownView(blocks: blocks).foregroundStyle(Theme.muted).padding(.leading, 12)
                .overlay(alignment: .leading) { Rectangle().fill(Theme.line).frame(width: 2) }
        case .table(let head, let rows): TableView(head: head, rows: rows)
        case .rule: Rectangle().fill(Theme.line).frame(height: 1).padding(.vertical, 6)
        case .task(let id): TaskCard(id: id)
        }
    }
}

/// 放得下就占满一屏宽，放不下横着滑。
private struct TableView: View {
    var head: [AttributedString]
    var rows: [[AttributedString]]
    @State private var room: CGFloat = 0

    var body: some View {
        ScrollView(.horizontal) {
            Columns(count: head.count, room: room) {
                ForEach(Array(head.enumerated()), id: \.offset) { cell($0.element, last: rows.isEmpty).fontWeight(.semibold) }
                ForEach(Array(rows.enumerated()), id: \.offset) { index, row in
                    ForEach(Array(head.indices), id: \.self) { cell($0 < row.count ? row[$0] : "", last: index == rows.count - 1) }
                }
            }
        }
        .scrollIndicators(.hidden)
        .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { room = $0 }
    }

    private func cell(_ text: AttributedString, last: Bool) -> some View {
        Prose(text).font(.subheadline)
            .padding(.vertical, 8).padding(.trailing, 16)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .overlay(alignment: .bottom) { if !last { Rectangle().fill(Theme.line).frame(height: 1) } }
    }

    /// 每一列按最宽的那格来，一格最多这么宽，再长就折行。
    private struct Columns: Layout {
        var count: Int
        var room: CGFloat
        private static let widest: CGFloat = 240

        struct Cache { var widths: [CGFloat] = []; var heights: [CGFloat] = [] }
        func makeCache(subviews: Subviews) -> Cache { measure(subviews) }
        func updateCache(_ cache: inout Cache, subviews: Subviews) { cache = measure(subviews) }

        private func measure(_ cells: Subviews) -> Cache {
            guard count > 0 else { return Cache() }
            var widths = (0..<count).map { column in
                stride(from: column, to: cells.count, by: count).map { min(Self.widest, cells[$0].sizeThatFits(.unspecified).width.rounded(.up)) }.max() ?? 0
            }
            let spare = (room - widths.reduce(0, +)) / CGFloat(count)
            if spare > 0 { widths = widths.map { $0 + spare } }
            let heights = stride(from: 0, to: cells.count, by: count).map { start in
                (start..<min(start + count, cells.count)).map { cells[$0].sizeThatFits(ProposedViewSize(width: widths[$0 - start], height: nil)).height }.max() ?? 0
            }
            return Cache(widths: widths, heights: heights)
        }

        func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) -> CGSize {
            CGSize(width: cache.widths.reduce(0, +), height: cache.heights.reduce(0, +))
        }

        func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) {
            var y = bounds.minY
            for (row, height) in cache.heights.enumerated() {
                var x = bounds.minX
                for (column, width) in cache.widths.enumerated() where row * count + column < subviews.count {
                    subviews[row * count + column].place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(width: width, height: height))
                    x += width
                }
                y += height
            }
        }
    }
}
