import CoreGraphics
import CryptoKit
import Foundation
import ImageIO
import Observation
import UniformTypeIdentifiers

/// 头像用到的图：项目的仓库图标和上传的图，Bot 的脸。按版本拉一次，画成固定大小存在手机上，以后打开应用直接用；列表再拉多少轮都不重下。
/// 每次连接各一本，跟着 `Connection` 走：连接没了就合上，之后才轮到的一张不拉、一张不存。手机上收在「哪个账号 + 哪台电脑」
/// 名下，换一个都不会串。
@MainActor @Observable
final class AvatarAlbum {
    /// 图自己分深浅色时两张都有。
    struct Picture: Sendable {
        var light: CGImage
        var dark: CGImage?
        func shown(dark isDark: Bool) -> CGImage { isDark ? dark ?? light : light }
    }

    /// 是哪一张：谁的、哪一版。
    private struct Print {
        /// 存在手机上的名字由它算。
        var name: [String]
        var original: @Sendable (API) async throws -> Data

        init?(_ project: Project) {
            guard let image = project.avatarImage else { return nil }
            name = [project.id, image.source.rawValue, image.version]
            original = { [id = project.id] in try await $0.avatar(id, image) }
        }
        init(_ bot: BotAvatar) {
            switch bot {
            // 拼出来的那种不用问电脑，画法跟仓库里的 SVG 图标一样。
            case .seed(let seed): name = ["bot", "seed", seed]; original = { _ in Data(BotFaces.svg(seed: seed).utf8) }
            case .upload(let file): name = ["bot", "upload", file]; original = { try await $0.uploaded(file) }
            }
        }
    }

    /// 原图 → 画好的；画不出来回 nil，照没有图的画首字母。
    typealias Draw = @Sendable (Data) async -> Picture?

    /// 有新的到了：只为让看着的那几处重画。
    private var arrived = 0
    /// nil = 手机上找过了，没有。
    @ObservationIgnored private var held: [URL: Picture?] = [:]
    /// 拿到了但没法用（不是图、坏了，或者电脑说没有）：这个版本不再要，下次打开应用再试。
    @ObservationIgnored private var unusable: Set<URL> = []
    @ObservationIgnored private var coming: Set<URL> = []
    /// 合上就不再打开。
    @ObservationIgnored private var closed = false
    @ObservationIgnored private let account: Account
    @ObservationIgnored private let shelf: URL
    @ObservationIgnored private let draw: Draw

    nonisolated static let shelf = URL.cachesDirectory.appending(path: "avatars")

    init(account: Account, shelf: URL = shelf, draw: @escaping Draw) {
        self.account = account
        self.shelf = shelf
        self.draw = draw
    }

    /// 这个项目的头像图；不用图、还没到、画不出来，都是 nil。
    func picture(_ project: Project, on api: API) -> Picture? { Print(project).flatMap { shown($0, api) } }
    func picture(_ bot: BotAvatar, on api: API) -> Picture? { shown(Print(bot), api) }

    private func shown(_ print: Print, _ api: API) -> Picture? {
        _ = arrived
        return closed ? nil : stored(place(print, api))
    }

    /// 把还没有的拉下来，顺手扔掉换下来的旧版本。随列表一轮轮叫它：上一轮没拉成的，这一轮接着拉。
    /// `bots` 是 nil：有哪些 Bot 还没问到，先不扔。
    func fetch(_ projects: [Project], bots: Set<BotAvatar>? = [], from api: API) async {
        guard !closed else { return }
        let wanted = (projects.compactMap(Print.init) + (bots ?? []).map(Print.init)).map { ($0, place($0, api)) }
        if bots != nil { prune(folder(api), keeping: Set(wanted.map(\.1))) }
        let missing = wanted.filter { stored($0.1) == nil && !unusable.contains($0.1) && coming.insert($0.1).inserted }
        // 经 Hub 时几十张一起要会挤着别的请求。
        await withTaskGroup(of: Void.self) { group in
            var rest = missing.makeIterator()
            for _ in 0..<4 { if let next = rest.next() { group.addTask { await self.take(next.0, to: next.1, from: api) } } }
            while await group.next() != nil { if !closed, let next = rest.next() { group.addTask { await self.take(next.0, to: next.1, from: api) } } }
        }
    }

    /// 这次连接到头了。
    func close() {
        closed = true
        held = [:]
    }

    /// 别人家的图不留在手机上。先合上还开着的那本，不然它会接着往回存。
    nonisolated static func clear(_ shelf: URL = shelf) { try? FileManager.default.removeItem(at: shelf) }

    private func take(_ print: Print, to place: URL, from api: API) async {
        guard !closed else { return }
        var found: Picture?
        var answered = true
        do {
            let data = try await print.original(api)
            guard !closed else { return }
            found = await draw(data)
        } catch { answered = (error as? APIError)?.status == 404 }
        guard !closed else { return }
        coming.remove(place)
        guard answered else { return }
        guard let found else { unusable.insert(place); return }
        held[place] = found
        arrived += 1
        try? FileManager.default.createDirectory(at: place.deletingLastPathComponent(), withIntermediateDirectories: true)
        // 深色那张先落地：浅色的在，才算这一份存全了。
        if let dark = found.dark { try? AvatarRaster.png(dark)?.write(to: Self.darker(place), options: .atomic) }
        try? AvatarRaster.png(found.light)?.write(to: place, options: .atomic)
    }

    private func stored(_ place: URL) -> Picture? {
        if let known = held[place] { return known }
        let found = AvatarRaster.read(place).map { Picture(light: $0, dark: AvatarRaster.read(Self.darker(place))) }
        held[place] = .some(found)
        return found
    }

    private func prune(_ folder: URL, keeping: Set<URL>) {
        let names = Set(keeping.flatMap { [$0, Self.darker($0)] }.map(\.lastPathComponent))
        for file in (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? [] where !names.contains(file) {
            try? FileManager.default.removeItem(at: folder.appending(path: file))
        }
        held = held.filter { $0.key.deletingLastPathComponent().path != folder.path || keeping.contains($0.key) }
    }

    /// 同一个网址也可能换了账号，凭证算进名字里；散列过的，倒推不回去。
    private func folder(_ api: API) -> URL { shelf.appending(path: Self.name([account.url, account.credential, api.client.machineId ?? ""])) }
    private func place(_ print: Print, _ api: API) -> URL { folder(api).appending(path: "\(Self.name(print.name)).png") }
    private static func darker(_ place: URL) -> URL { place.deletingPathExtension().appendingPathExtension("dark.png") }
    private static func name(_ parts: [String]) -> String {
        SHA256.hash(data: Data(parts.joined(separator: "\n").utf8)).prefix(12).map { String(format: "%02x", $0) }.joined()
    }
}

/// 把位图画成头像那么大的一方：照电脑上的 `object-fit: cover`，短边铺满、长边居中裁掉。
enum AvatarRaster {
    /// 最大的头像在三倍屏上也够。
    static let side = 144
    /// 解开要占内存，一张图标用不着这么大；拿超大图来的当画不出。
    private static let mostPixels = 50_000_000
    /// 长边是短边的几倍。再长的裁成一方也认不出是什么，照短边缩完却还是一大条。
    private static let mostStretch = 64

    /// PNG、JPEG、WebP、GIF、ICO。一份里有好几张的（ICO）取最大的那张。
    static func square(_ data: Data) -> CGImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary) else { return nil }
        let sizes = (0..<CGImageSourceGetCount(source)).compactMap { index -> (index: Int, width: Int, height: Int)? in
            guard let info = CGImageSourceCopyPropertiesAtIndex(source, index, nil) as? [CFString: Any],
                  let width = info[kCGImagePropertyPixelWidth] as? Int, let height = info[kCGImagePropertyPixelHeight] as? Int, width > 0, height > 0 else { return nil }
            return (index, width, height)
        }
        // 一样大时取前一张：动图认第一帧。
        guard let best = sizes.max(by: { $0.width * $0.height < $1.width * $1.height || ($0.width * $0.height == $1.width * $1.height && $0.index > $1.index) }),
              best.width <= mostPixels / best.height else { return nil }
        let long = max(best.width, best.height), short = min(best.width, best.height)
        guard long <= short * mostStretch else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: min(long, side * long / short + 1),
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, best.index, options as CFDictionary).flatMap(cover)
    }

    static func cover(_ image: CGImage) -> CGImage? {
        guard let canvas = CGContext(data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        canvas.interpolationQuality = .high
        let scale = Double(side) / Double(min(image.width, image.height)), width = Double(image.width) * scale, height = Double(image.height) * scale
        canvas.draw(image, in: CGRect(x: (Double(side) - width) / 2, y: (Double(side) - height) / 2, width: width, height: height))
        return canvas.makeImage()
    }

    /// 整张都是透明的：画上去等于没有。
    static func isBlank(_ image: CGImage) -> Bool {
        var alpha = [UInt8](repeating: 0, count: side * side)
        alpha.withUnsafeMutableBytes { bytes in
            CGContext(data: bytes.baseAddress, width: side, height: side, bitsPerComponent: 8, bytesPerRow: side, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.alphaOnly.rawValue)?
                .draw(image, in: CGRect(x: 0, y: 0, width: side, height: side))
        }
        return alpha.allSatisfy { $0 == 0 }
    }

    static func png(_ image: CGImage) -> Data? {
        let data = NSMutableData()
        guard let out = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(out, image, nil)
        return CGImageDestinationFinalize(out) ? data as Data : nil
    }

    static func read(_ file: URL) -> CGImage? {
        guard let data = try? Data(contentsOf: file), let source = CGImageSourceCreateWithData(data as CFData, nil), CGImageSourceGetStatus(source) == .statusComplete else { return nil }
        return CGImageSourceCreateImageAtIndex(source, 0, nil)
    }
}
