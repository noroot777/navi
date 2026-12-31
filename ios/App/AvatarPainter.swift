import WebKit

/// 把电脑给的头像图画成固定大小的位图。位图格式系统自己认；仓库图标多半是 SVG，系统没有能画任意 SVG 的接口，交给网页引擎
/// 当 `<img>` 画一次再存成位图，跟电脑上是同一种画法。
///
/// SVG 来自仓库，不可信：`<img>` 里的 SVG 按规范不跑脚本、不取外部资源，这里再关掉页面脚本、用 CSP 只放行图片自己、不留任何
/// 网站数据、不许跳去别处。
@MainActor
final class AvatarPainter: NSObject, WKNavigationDelegate {
    private static let shared = AvatarPainter()
    /// 画一张平时几十毫秒，故意写得很难画的不等它。
    private static let patience = Duration.seconds(8)
    private static let size = CGSize(width: 48, height: 48)

    private var web: WKWebView?
    private var last: Task<AvatarAlbum.Picture?, Never>?
    private var loaded: CheckedContinuation<Void, Never>?

    nonisolated static func draw(_ data: Data) async -> AvatarAlbum.Picture? {
        if let square = AvatarRaster.square(data) { return .init(light: square) }
        guard let text = String(data: data, encoding: .utf8), text.contains("<svg") else { return nil }
        return await shared.queue(text)
    }

    /// 一次画一张；后面没有了就把网页进程放掉。
    private func queue(_ svg: String) async -> AvatarAlbum.Picture? {
        let before = last
        let mine = Task { _ = await before?.value; return await paint(svg) }
        last = mine
        defer { if last == mine { last = nil; web = nil } }
        return await mine.value
    }

    private func paint(_ svg: String) async -> AvatarAlbum.Picture? {
        let web = web ?? makeWeb()
        self.web = web
        return await withCheckedContinuation { done in
            var answer: CheckedContinuation<AvatarAlbum.Picture?, Never>? = done
            let settle = { (picture: AvatarAlbum.Picture?) in answer?.resume(returning: picture); answer = nil }
            Task {
                var picture = await shot(svg, dark: false, web).map { AvatarAlbum.Picture(light: $0) }
                // 图自己写了深色样子的才多画一张。
                if picture != nil, svg.contains("prefers-color-scheme") { picture?.dark = await shot(svg, dark: true, web) }
                settle(picture)
            }
            Task {
                try? await Task.sleep(for: Self.patience)
                guard answer != nil else { return }
                settle(nil)
                // 还卡在上一张里的那个网页不再用。
                loaded?.resume()
                loaded = nil
                self.web = nil
            }
        }
    }

    private func makeWeb() -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = false
        let web = WKWebView(frame: CGRect(origin: .zero, size: Self.size), configuration: config)
        web.isOpaque = false
        web.backgroundColor = .clear
        web.scrollView.backgroundColor = .clear
        web.navigationDelegate = self
        return web
    }

    private func shot(_ svg: String, dark: Bool, _ web: WKWebView) async -> CGImage? {
        // 没挂到窗口上的视图不会自己更新深浅色，得催一下。
        web.overrideUserInterfaceStyle = dark ? .dark : .light
        web.updateTraitsIfNeeded()
        await withCheckedContinuation { go in
            loaded = go
            web.loadHTMLString("""
            <!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
            <meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="\(dark ? "dark" : "light")">
            <style>html, body { margin: 0; background: transparent } img { display: block; width: 100vw; height: 100vh; object-fit: cover }</style>
            <img src="data:image/svg+xml;base64,\(Data(svg.utf8).base64EncodedString())">
            """, baseURL: nil)
        }
        // 应用自己问的这一句不受「关掉页面脚本」影响；坏的 SVG 在这里报错，不会把「图片坏了」那个记号拍下来。
        guard self.web === web, (try? await web.callAsyncJavaScript("await document.images[0].decode(); return true", contentWorld: .defaultClient)) as? Bool == true else { return nil }
        let config = WKSnapshotConfiguration()
        config.rect = CGRect(origin: .zero, size: Self.size)
        guard let image = try? await web.takeSnapshot(configuration: config).cgImage, let square = AvatarRaster.cover(image) else { return nil }
        return AvatarRaster.isBlank(square) ? nil : square
    }

    func webView(_ web: WKWebView, didFinish navigation: WKNavigation!) {
        loaded?.resume()
        loaded = nil
    }

    func webView(_ web: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        action.request.url?.absoluteString == "about:blank" ? .allow : .cancel
    }
}
