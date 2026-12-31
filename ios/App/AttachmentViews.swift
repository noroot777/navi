import QuickLook
import SwiftUI

/// 发出去之前，输入框上面那一排。
struct TrayStrip: View {
    var tray: Tray
    var desk: Desk
    @State private var shown: URL?

    var body: some View {
        if !tray.isEmpty || tray.trouble != nil {
            VStack(alignment: .leading, spacing: 6) {
                if !tray.isEmpty {
                    ScrollView(.horizontal) {
                        HStack(spacing: 10) { ForEach(tray.items) { TrayTile(item: $0, tray: tray, desk: desk, shown: $shown) } }.padding(.trailing, 8)
                    }
                    .scrollIndicators(.hidden)
                }
                if let trouble = tray.trouble { Text(trouble).font(.footnote).foregroundStyle(Theme.danger).fixedSize(horizontal: false, vertical: true) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .quickLookPreview($shown)
        }
    }
}

private struct TrayTile: View {
    var item: Tray.Item
    var tray: Tray
    var desk: Desk
    @Binding var shown: URL?

    private var file: AttachedFile? { item.path.map { AttachedFile($0, uploads: desk.uploads) } }

    var body: some View {
        Button(action: tap) {
            Group {
                if item.image { Thumbnail(local: item.file, file: file, desk: desk).frame(width: 64, height: 64) }
                else { FileLabel(name: item.name).frame(maxWidth: 180, minHeight: 64).background(Theme.raised) }
            }
            .overlay { cover }
            .clipShape(.rect(cornerRadius: 10))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(item.failure == nil ? item.name : "重新上传 \(item.name)")
        .accessibilityValue(progress)
        .overlay(alignment: .topTrailing) {
            Button { tray.remove(item.id) } label: {
                Image(systemName: "xmark").font(.system(size: 9, weight: .bold)).foregroundStyle(Theme.onInk)
                    .frame(width: 20, height: 20).background(Theme.ink, in: .circle).overlay { Circle().stroke(Theme.background, lineWidth: 1.5) }
                    .frame(width: 36, height: 36).contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("去掉 \(item.name)")
            .offset(x: 14, y: -8)
        }
        .padding(.top, 8)
    }

    private var progress: String {
        switch item.state {
        case .waiting: "等着上传"
        case .sending(let part): "上传中 \(Int(part * 100))%"
        case .failed: "没传上"
        case .ready: ""
        }
    }

    @ViewBuilder private var cover: some View {
        switch item.state {
        case .ready: EmptyView()
        case .waiting: veil { ProgressView().tint(.white) }
        case .sending(let part):
            veil {
                Circle().stroke(.white.opacity(0.35), lineWidth: 3).overlay { Circle().trim(from: 0, to: max(0.04, part)).stroke(.white, style: .init(lineWidth: 3, lineCap: .round)).rotationEffect(.degrees(-90)) }
                    .frame(width: 24, height: 24).animation(.linear(duration: 0.2), value: part)
            }
        case .failed: veil { Image(systemName: "arrow.clockwise").font(.body.weight(.semibold)).foregroundStyle(.white) }
        }
    }

    private func veil(@ViewBuilder _ content: () -> some View) -> some View { Color.black.opacity(0.5).overlay(content: content) }

    private func tap() {
        if item.failure != nil { Background.finish(tray.retry(item.id, to: desk)) }
        else if let local = item.file { shown = local }
        else if let file { Task { shown = try? await desk.files.get(file, desk.api) } }
    }
}

extension EnvironmentValues {
    /// 点开看的那一份附件。
    @Entry var attachmentPreview: Binding<URL?> = .constant(nil)
    /// 离屏幕还远，只画出来量一下多高：图占的地方是定的，不去取。
    @Entry var onlyMeasuring = false
}

extension View {
    /// 里面的消息点开附件，归这一层打开：会话滚远的整段会收走，记在那一句自己身上的话，正看着的会跟着关掉。
    func previewsAttachments() -> some View { modifier(PreviewsAttachments()) }
}

private struct PreviewsAttachments: ViewModifier {
    @State private var shown: URL?

    func body(content: Content) -> some View { content.environment(\.attachmentPreview, $shown).quickLookPreview($shown) }
}

/// 一句话带着的附件：图片三张一排，别的写名字，都能点开。
struct MessageAttachments: View {
    @Environment(AppModel.self) private var app
    var paths: [String]
    var desk: Desk
    var alignment = HorizontalAlignment.trailing
    /// 垫在底下的颜色，跟所在那块分得开。
    var plate = Theme.raised
    @Environment(\.attachmentPreview) @Binding private var shown: URL?
    @State private var opening: String?

    private struct One: Identifiable { var id: String; var file: AttachedFile }

    var body: some View {
        let all = paths.enumerated().filter { paths.firstIndex(of: $0.element) == $0.offset }.map { One(id: $0.element, file: AttachedFile($0.element, uploads: desk.uploads)) }
        let images = all.filter(\.file.image)
        VStack(alignment: alignment, spacing: 6) {
            ForEach(Array(stride(from: 0, to: images.count, by: 3)), id: \.self) { start in
                HStack(spacing: 6) {
                    ForEach(images[start..<min(start + 3, images.count)]) { one in
                        Thumbnail(file: one.file, desk: desk, plate: plate, open: { shown = $0 }).frame(width: 92, height: 92).clipShape(.rect(cornerRadius: 12))
                    }
                }
            }
            ForEach(all.filter { !$0.file.image }) { one in
                Button { open(one) } label: { FileLabel(name: one.file.name, busy: opening == one.id).frame(minHeight: 44).background(plate, in: .rect(cornerRadius: 12)).contentShape(.rect) }
                    .buttonStyle(.plain)
                    .disabled(one.file.uploaded == nil)
                    .accessibilityHint(one.file.uploaded == nil ? "" : "打开")
            }
        }
    }

    private func open(_ one: One) {
        guard opening == nil else { return }
        opening = one.id
        Task {
            do { shown = try await desk.files.get(one.file, desk.api) }
            catch is AttachmentFiles.Gone { app.notice = Notice("打不开「\(one.file.name)」", "电脑上已经没有这个文件，或者不让你看。") }
            catch { app.notice = Notice("打不开「\(one.file.name)」", error) }
            opening = nil
        }
    }
}

private struct FileLabel: View {
    var name: String
    var busy = false

    var body: some View {
        HStack(spacing: 8) {
            if busy { ProgressView().controlSize(.small) } else { Image(systemName: "doc").foregroundStyle(Theme.muted) }
            Text(name).lineLimit(2).truncationMode(.middle).multilineTextAlignment(.leading)
        }
        .font(.footnote)
        .padding(.horizontal, 12).padding(.vertical, 8)
    }
}

/// 一张图缩小了看。手机上有就用手机上的，没有就去电脑上取；取不到的留个记号，点一下再取。取到了却画不出来的写名字。
struct Thumbnail: View {
    var local: URL?
    var file: AttachedFile?
    var desk: Desk
    var plate = Theme.raised
    /// 不给就只是画，点按归外面那颗键。
    var open: ((URL) -> Void)?
    @Environment(\.onlyMeasuring) private var measuring
    @State private var look: AttachmentFiles.Look?
    @State private var missed: Missed?

    private enum Missed { case gone, failed }
    private struct Wanted: Equatable { var local: URL?; var file: AttachedFile?; var measuring: Bool }
    private var name: String { file?.name ?? local?.lastPathComponent ?? "" }
    private var drawn: CGImage? { look?.small ?? desk.files.drawn(file) }

    var body: some View {
        if let open {
            Button { if let look { open(look.original) } else if missed == .failed { Task { await load() } } } label: { picture }
                .buttonStyle(.plain)
                .accessibilityLabel(said)
        } else { picture }
    }

    private var said: String {
        switch missed {
        case .gone: "图片已经不在了：\(name)"
        case .failed: "没取到，重新取图片 \(name)"
        case nil: look != nil && drawn == nil ? "打开 \(name)" : "查看图片 \(name)"
        }
    }

    private var picture: some View {
        // 图按原比例撑满，撑出去的部分不参与排版。
        plate
            .overlay {
                if missed == .gone { Image(systemName: "photo.badge.exclamationmark").foregroundStyle(Theme.faint) }
                else if let drawn { Image(decorative: drawn, scale: 1).resizable().scaledToFill() }
                else if look != nil {
                    VStack(spacing: 4) {
                        Image(systemName: "doc").foregroundStyle(Theme.muted)
                        Text(name).font(.caption2).lineLimit(2).truncationMode(.middle).multilineTextAlignment(.center)
                    }
                    .padding(6)
                }
                else if missed == .failed { Image(systemName: "arrow.clockwise").foregroundStyle(Theme.muted) }
                else if open != nil || file != nil { ProgressView() }
            }
            .clipped()
            .contentShape(.rect)
            .task(id: Wanted(local: local, file: file, measuring: measuring)) { if !measuring { await load() } }
    }

    private func load() async {
        missed = nil
        do { look = try await desk.files.look(file, local: local, desk.api) ?? look }
        catch is AttachmentFiles.Gone { look = nil; missed = .gone }
        catch { if !Task.isCancelled { missed = .failed } }
    }
}
