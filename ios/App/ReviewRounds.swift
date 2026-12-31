import QuickLook
import SwiftUI

/// 历轮审查的结论。出了结论的收着，点开看报告；能按意见修复的那一轮，键在它自己那张卡上。
struct ReviewRounds: View {
    var board: ReviewBoard
    /// 之前那几轮摆出来没有。平时只摆最近一轮：这一块在最底下，全摆开会把最新那句话顶出屏幕。
    @State private var all = false
    /// 人自己开合过的那几轮。
    @State private var opened: [String: Bool] = [:]
    @State private var headHeight: CGFloat = 0

    var body: some View {
        let rounds = board.rounds, fixable = board.entry?.repair
        // 能修复的那一轮也一直摆着：它后面可能还排着合并之后审的那几轮。
        let earlier = rounds.firstIndex { $0.id == fixable } ?? max(0, rounds.count - 1)
        VStack(spacing: 8) {
            if earlier > 0 {
                Fold(open: $all) { toggle in
                    VStack(spacing: 8) {
                        Button(action: toggle) {
                            Text(all ? "收起之前的审查" : "之前还有 \(earlier) 轮审查").font(.footnote.weight(.medium)).foregroundStyle(Theme.muted)
                                .frame(maxWidth: .infinity, minHeight: 36).contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .background(Theme.background)
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { headHeight = $0 }
                        .pinned()
                        if all { ForEach(rounds.prefix(earlier), content: card).environment(\.foldCeiling, headHeight) }
                    }
                }
            }
            ForEach(rounds.dropFirst(earlier), content: card)
        }
    }

    private func card(_ round: ReviewRound) -> some View { RoundCard(board: board, round: round, picked: $opened[round.id]) }

    /// 点开过的截图落成的临时文件（系统的预览只认文件）。
    static let shots = FileManager.default.temporaryDirectory.appending(path: "review")
    static func forgetShots() { try? FileManager.default.removeItem(at: shots) }
}

private struct RoundCard: View {
    var board: ReviewBoard
    var round: ReviewRound
    @Binding var picked: Bool?
    @State private var shown: URL?

    /// 还在审的摊开，让人跟着看；人自己点过就听人的。
    private var open: Bool { picked ?? (round.verdict == .running) }

    private var color: Color {
        switch round.verdict {
        case .passed: Theme.ok
        case .failed: Theme.danger
        case .running: Theme.run
        case .none: Theme.faint
        }
    }

    var body: some View {
        Fold(open: Binding { open } set: { picked = $0 }) { toggle in
            VStack(alignment: .leading, spacing: 0) {
                Button(action: toggle) {
                    HStack(spacing: 8) {
                        VStack(alignment: .leading, spacing: 1) {
                            Text(round.title).font(.subheadline.weight(.medium))
                            if let reviewer = round.reviewer { Text(reviewer).font(.caption).foregroundStyle(Theme.faint).lineLimit(1) }
                        }
                        Spacer()
                        Text(round.label).font(.footnote.weight(.medium)).foregroundStyle(color).multilineTextAlignment(.trailing)
                        Image(systemName: open ? "chevron.up" : "chevron.down").font(.caption2).foregroundStyle(Theme.faint)
                    }
                    .padding(.horizontal, 14).padding(.vertical, 7).frame(minHeight: 48).contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityValue(open ? "已展开" : "已收起")
                .background(Theme.panel)
                .overlay(alignment: .bottom) { if open { Rectangle().fill(Theme.line).frame(height: 1) } }
                .pinned()
                if open {
                    VStack(alignment: .leading, spacing: 12) {
                        if round.report.trimmed.isEmpty {
                            Text(round.missing).font(.footnote).foregroundStyle(Theme.muted)
                        } else { MarkdownView(blocks: Markdown.parse(round.report)) }
                        if let said = round.said { Text(said).font(.footnote).foregroundStyle(Theme.muted) }
                        if !round.screenshots.isEmpty {
                            ScrollView(.horizontal) {
                                LazyHStack(spacing: 8) { ForEach(round.screenshots, id: \.self) { Shot(taskId: board.id, round: round, name: $0, api: board.desk.api, shown: $shown) } }
                            }
                            .scrollIndicators(.hidden).frame(height: 86)
                        }
                        if round.expired > 0 { Text("\(round.expired) 张截图过了保留期，已经删掉").font(.footnote).foregroundStyle(Theme.faint) }
                    }
                    .padding(14)
                }
                if board.entry?.repair == round.id {
                    let fixing = board.sending?.act == .repair
                    Button(!fixing ? "按意见修复" : board.sending?.checking == true ? "正在核对…" : "正在开始…") { Task { await board.repair() } }
                        .buttonStyle(SolidButton(wide: false)).disabled(board.sending != nil)
                        .padding(.horizontal, 14).padding(.top, 6).padding(.bottom, 14)
                }
            }
        }
        .background(Theme.panel).clipShape(.rect(cornerRadius: 16))
        .quickLookPreview($shown)
    }
}

/// 一张截图。取回来先落成临时文件，点开交给系统的预览（能放大、能存）。
private struct Shot: View {
    var taskId: String
    var round: ReviewRound
    var name: String
    var api: API
    @Binding var shown: URL?
    @State private var file: URL?
    @State private var thumb: UIImage?
    @State private var failed = false

    var body: some View {
        Button { if let file { shown = file } else if failed { Task { await load() } } } label: {
            ZStack {
                Theme.raised
                if let thumb { Image(uiImage: thumb).resizable().scaledToFill() }
                else if failed { Image(systemName: "arrow.clockwise").foregroundStyle(Theme.muted) }
                else { ProgressView() }
            }
            .frame(width: 136, height: 86).clipShape(.rect(cornerRadius: 8))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(failed ? "没取到，重新取截图 \(name)" : "查看截图 \(name)")
        .task { await load() }
    }

    private func load() async {
        failed = false
        do {
            let data = try await api.screenshot(taskId, of: round, name: name)
            let folder = ReviewRounds.shots.appending(path: "\(taskId)-\(round.id.replacing(":", with: "-"))")
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let url = folder.appending(path: name.replacing("/", with: "_"))
            try data.write(to: url, options: .completeFileProtection)
            thumb = await UIImage(data: data)?.byPreparingThumbnail(ofSize: CGSize(width: 408, height: 258 * 3))
            file = url
        } catch { failed = !Task.isCancelled }
    }
}
