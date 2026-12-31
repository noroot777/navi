import AVFoundation
import SwiftUI
import VisionKit

/// 扫电脑上那张二维码。相机只在这一屏打开着的时候用，画面不存也不传。
struct ScannerView: View {
    var found: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var allowed: Bool?

    var body: some View {
        ZStack(alignment: .bottom) {
            Color.black.ignoresSafeArea()
            if allowed == true { Camera(found: found).ignoresSafeArea() }
            if let allowed {
                VStack(spacing: 12) {
                    Text(allowed ? "在电脑上的 Navi 里打开「设置 → 默认规则 → 远程访问 → 扫码添加」，对准那张二维码" : "没有相机权限，扫不了码").multilineTextAlignment(.center)
                    if !allowed {
                        Button("去系统设置里打开") { openURL(URL(string: UIApplication.openSettingsURLString)!) }.fontWeight(.semibold).frame(minHeight: 44)
                    }
                }
                .font(.subheadline)
                .padding(16)
                .frame(maxWidth: .infinity)
                .background(.black.opacity(0.7), in: .rect(cornerRadius: 14))
                .padding(24)
            }
        }
        .overlay(alignment: .topLeading) {
            Button { dismiss() } label: {
                Image(systemName: "xmark").font(.body.weight(.medium)).frame(width: 44, height: 44).background(.black.opacity(0.5), in: .circle)
            }
            .accessibilityLabel("关闭扫码")
            .padding(16)
        }
        .foregroundStyle(.white)
        .task { allowed = await AVCaptureDevice.requestAccess(for: .video) }
    }
}

private struct Camera: UIViewControllerRepresentable {
    var found: (String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(found) }

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])], isHighlightingEnabled: true)
        scanner.delegate = context.coordinator
        try? scanner.startScanning()
        return scanner
    }

    func updateUIViewController(_ scanner: DataScannerViewController, context: Context) {}
    static func dismantleUIViewController(_ scanner: DataScannerViewController, coordinator: Coordinator) { scanner.stopScanning() }

    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        private var found: ((String) -> Void)?
        init(_ found: @escaping (String) -> Void) { self.found = found }

        func dataScanner(_ scanner: DataScannerViewController, didAdd items: [RecognizedItem], allItems: [RecognizedItem]) {
            for case .barcode(let code) in items {
                guard let text = code.payloadStringValue else { continue }
                // 一张码会连着报好几次，只收第一次。
                found?(text)
                found = nil
            }
        }
    }
}
