import AVFoundation
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// 输入框旁的那颗加号：从照片、相机、文件、剪贴板里挑，挑好就进附件盘开始传。回复、新建任务、答提问用的是同一颗。
struct AttachButton: View {
    var tray: Tray
    var desk: Desk

    @Environment(\.openURL) private var openURL
    @State private var photos = false
    @State private var files = false
    @State private var camera = false
    @State private var denied = false
    @State private var chosen: [PhotosPickerItem] = []

    var body: some View {
        Menu {
            Button("照片", systemImage: "photo.on.rectangle") { photos = true }
            if UIImagePickerController.isSourceTypeAvailable(.camera) { Button("拍照", systemImage: "camera", action: shoot) }
            Button("文件", systemImage: "folder") { files = true }
            Button("粘贴图片", systemImage: "doc.on.clipboard", action: paste)
        } label: {
            Label("添加附件", systemImage: "plus").labelStyle(.iconOnly).font(.title3).foregroundStyle(Theme.muted).frame(width: 36, height: 42).contentShape(.rect)
        }
        .buttonStyle(.borderless)
        .photosPicker(isPresented: $photos, selection: $chosen, matching: .images, preferredItemEncoding: .current)
        .fileImporter(isPresented: $files, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            switch result {
            case .success(let urls): add(urls.map { url in Tray.Pick(name: url.lastPathComponent, photo: false) { try Picture.take(url, photo: false) } })
            case .failure(let error): if (error as? CocoaError)?.code != .userCancelled { tray.refuse("文件没拿到：\(error.said)") }
            }
        }
        .fullScreenCover(isPresented: $camera) {
            CameraView { shot in
                add([Tray.Pick(name: "照片.jpg", photo: true) {
                    try Picture.put("照片.jpg") { try shot.jpegData(compressionQuality: 0.95)?.write(to: $0) }
                }])
            }
            .ignoresSafeArea()
        }
        .alert("没有相机权限", isPresented: $denied) {
            Button("去系统设置里打开") { openURL(URL(string: UIApplication.openSettingsURLString)!) }
            Button("取消", role: .cancel) {}
        } message: { Text("打开以后回来再拍。") }
        .onChange(of: chosen) {
            guard !chosen.isEmpty else { return }
            add(chosen.map { item in
                Tray.Pick(name: "照片", photo: true) {
                    guard let photo = try await item.loadTransferable(type: PickedPhoto.self) else { throw Said("照片取不出来") }
                    return photo.file
                }
            })
            chosen = []
        }
    }

    private func add(_ picks: [Tray.Pick]) { Background.finish(tray.add(picks, to: desk)) }

    private func shoot() {
        Task { if await AVCaptureDevice.requestAccess(for: .video) { camera = true } else { denied = true } }
    }

    private func paste() {
        let found = UIPasteboard.general.itemProviders.compactMap(Pasted.init)
        if found.isEmpty { tray.refuse("剪贴板里没有图片") }
        else { add(found.map { pasted in Tray.Pick(name: "粘贴的图片", photo: true) { try await pasted.load() } }) }
    }
}

/// 从相册里来的一张：系统把原图落成文件交过来，不进内存。
private struct PickedPhoto: Transferable {
    var file: URL
    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .image) { PickedPhoto(file: try Picture.take($0.file, photo: true)) }
    }
}

/// 剪贴板里的一张。同一张图常常给好几种格式：会动的、没压过的在先。
private struct Pasted: @unchecked Sendable {
    let provider: NSItemProvider
    let type: UTType

    init?(_ provider: NSItemProvider) {
        let types = provider.registeredTypeIdentifiers.compactMap { UTType($0) }.filter { $0.conforms(to: .image) }
        guard let type = Picture.vision.sorted(by: { $0 == .gif && $1 != .gif || $0 == .png && $1 == .jpeg }).first(where: types.contains) ?? types.first else { return nil }
        self.provider = provider
        self.type = type
    }

    func load() async throws -> URL {
        try await withCheckedThrowingContinuation { done in
            _ = provider.loadFileRepresentation(for: type) { [type] file, _, error in
                done.resume(with: Result {
                    guard let file else { throw error ?? CocoaError(.fileReadUnknown) }
                    return try Picture.take(file, photo: true, named: "粘贴的图片.\(type.preferredFilenameExtension ?? "png")")
                })
            }
        }
    }
}

/// 系统的拍照界面。拍下的直接交出来，不存进相册。
private struct CameraView: UIViewControllerRepresentable {
    var shot: (UIImage) -> Void
    @Environment(\.dismiss) private var dismiss

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let camera = UIImagePickerController()
        camera.sourceType = .camera
        camera.delegate = context.coordinator
        return camera
    }
    func updateUIViewController(_ camera: UIImagePickerController, context: Context) {}
    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        private let view: CameraView
        init(_ view: CameraView) { self.view = view }
        func imagePickerController(_ camera: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let image = info[.originalImage] as? UIImage { view.shot(image) }
            view.dismiss()
        }
        func imagePickerControllerDidCancel(_ camera: UIImagePickerController) { view.dismiss() }
    }
}

/// 切到后台时跟系统多要一会儿，把在传的传完。要不到就断，回来能重试。
@MainActor
enum Background {
    static func finish(_ work: Task<Void, Never>?) {
        guard let work else { return }
        let hold = Hold()
        hold.id = UIApplication.shared.beginBackgroundTask { hold.end() }
        Task { await work.value; hold.end() }
    }

    @MainActor private final class Hold {
        var id = UIBackgroundTaskIdentifier.invalid
        func end() {
            UIApplication.shared.endBackgroundTask(id)
            id = .invalid
        }
    }
}
