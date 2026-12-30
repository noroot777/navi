import QuickLook
import SwiftUI

/// 历轮审查的结论。出了结论的收着，点开看报告；派审查在电脑上做。
struct ReviewRounds: View {
    var taskId: String
    var rounds: [ReviewRound]
    var api: API

    var body: some View {
        VStack(spacing: 8) { ForEach(rounds) { RoundCard(taskId: taskId, round: $0, api: api) } }
    }
}

private struct RoundCard: View {
    var taskId: String
    var round: ReviewRound
    var api: API
    @State private var open: Bool?
    @State private var shown: URL?

    /// 还在审的摊开，让人跟着看；人自己点过就听人的。
    private var isOpen: Bool { open ?? (round.verdict == .running) }

    private var verdict: (label: String, color: Color) {
        switch round.verdict {
        case .passed: ("已通过", Theme.ok)
        case .failed: ("未通过", Theme.danger)
        case .running: ("进行中", Theme.run)
        case .none: ("无结论", Theme.faint)
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button { open = !isOpen } label: {
                HStack(spacing: 8) {
                    Text("第 \(round.round) 轮审查").font(.subheadline.weight(.medium))
                    Spacer()
                    Text(verdict.label).font(.footnote.weight(.medium)).foregroundStyle(verdict.color)
                    Image(systemName: isOpen ? "chevron.up" : "chevron.down").font(.caption2).foregroundStyle(Theme.faint)
                }
                .padding(.horizontal, 14).frame(minHeight: 48).contentShape(.rect)
            }
            .buttonStyle(.plain)
            if isOpen {
                VStack(alignment: .leading, spacing: 12) {
                    if round.report.trimmed.isEmpty {
                        Text(round.verdict == .running ? "报告要等这一轮结束才有" : "这一轮没有留下报告").font(.footnote).foregroundStyle(Theme.faint)
                    } else { MarkdownView(blocks: Markdown.parse(round.report)) }
                    if !round.screenshots.isEmpty {
                        ScrollView(.horizontal) {
                            LazyHStack(spacing: 8) { ForEach(round.screenshots, id: \.self) { Shot(taskId: taskId, round: round.round, name: $0, api: api, shown: $shown) } }
                        }
                        .scrollIndicators(.hidden).frame(height: 86)
                    }
                }
                .padding(14)
                .overlay(alignment: .top) { Rectangle().fill(Theme.line).frame(height: 1) }
            }
        }
        .background(Theme.panel, in: .rect(cornerRadius: 16))
        .quickLookPreview($shown)
    }
}

/// 一张截图。取回来先落成临时文件，点开交给系统的预览（能放大、能存）。
private struct Shot: View {
    var taskId: String
    var round: Int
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
            let data = try await api.screenshot(taskId, round: round, name: name)
            let folder = FileManager.default.temporaryDirectory.appending(path: "review/\(taskId)-\(round)")
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let url = folder.appending(path: name.replacing("/", with: "_"))
            try data.write(to: url, options: .completeFileProtection)
            thumb = await UIImage(data: data)?.byPreparingThumbnail(ofSize: CGSize(width: 408, height: 258 * 3))
            file = url
        } catch { failed = !Task.isCancelled }
    }
}
