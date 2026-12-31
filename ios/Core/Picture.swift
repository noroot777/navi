import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// 要传的一份：图片转成智能体读得懂的格式、压到收得下的大小，别的文件原样。一次只解一张，解的时候就缩着解。
enum Picture {
    struct Ready: Equatable, Sendable {
        var file: URL
        var name: String
        var mime: String
        var image: Bool
    }

    /// 收不下，换一份才行；重试没用。
    struct Refused: LocalizedError, Equatable {
        var text: String
        init(_ text: String) { self.text = text }
        var errorDescription: String? { text }
    }

    /// 同 shared/src/index.ts 的 maxBytesFor。
    static let imageLimit = 5 << 20, fileLimit = 20 << 20
    static let vision: [UTType] = [.jpeg, .png, .gif, .webP]
    /// 再大的图智能体自己也会缩；一张长截图（1179 × 13000）还在这个数以内，字不糊。
    private static let pixels = 16_000_000.0

    static func tooBig(_ name: String, _ limit: Int) -> Refused { Refused("「\(name)」超过 \(limit >> 20)MB，没加上") }

    /// `photo`：来自相册、相机、剪贴板，一定要变成看得懂的图。从「文件」里挑的只转 HEIC，别的格式是人特意选的。
    static func prepare(_ file: URL, photo: Bool) throws -> Ready {
        let name = file.lastPathComponent, size = size(file)
        guard size > 0 else { throw Refused("「\(name)」是空的，没加上") }
        let named = UTType(filenameExtension: file.pathExtension)
        guard let source = CGImageSourceCreateWithURL(file as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary),
              let type = (CGImageSourceGetType(source) as String?).flatMap(UTType.init), type.conforms(to: .image), !type.conforms(to: .svg), CGImageSourceGetCount(source) > 0,
              photo || vision.contains(type) || type.conforms(to: .heic) || type.conforms(to: .heif) else {
            guard size <= fileLimit else { throw tooBig(name, fileLimit) }
            // 名字是图、里面不是：照普通文件传。
            let mime = named.flatMap { vision.contains($0) ? nil : $0.preferredMIMEType } ?? "application/octet-stream"
            return Ready(file: file, name: name, mime: mime, image: false)
        }

        func ready(_ file: URL, _ type: UTType) -> Ready {
            let fits = named?.conforms(to: type) == true
            return Ready(file: file, name: fits ? name : "\(file.deletingPathExtension().lastPathComponent).\(type.preferredFilenameExtension ?? "jpg")", mime: type.preferredMIMEType ?? "image/jpeg", image: true)
        }
        let info = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any] ?? [:]
        let upright = info[kCGImagePropertyOrientation] as? Int ?? 1 == 1
        let moves = CGImageSourceGetCount(source) > 1
        // 动图重画就不动了。
        if type == .gif || (moves && vision.contains(type) && type != .jpeg) {
            guard size <= imageLimit else { throw tooBig(name, imageLimit) }
            return ready(file, type)
        }
        let out = file.deletingLastPathComponent().appending(path: "ready").appending(path: name)
        try FileManager.default.createDirectory(at: out.deletingLastPathComponent(), withIntermediateDirectories: true)
        if size <= imageLimit, upright {
            let telling = info[kCGImagePropertyGPSDictionary] != nil || (info[kCGImagePropertyTIFFDictionary] as? [CFString: Any])?[kCGImagePropertyTIFFModel] != nil
            if type == .png || type == .webP, !telling { return ready(file, type) }
            if type == .jpeg, strip(source, to: out), Self.size(out) <= imageLimit { return ready(out, type) }
            // PNG 去不干净机型，重存一遍也不掉画质。
            if type == .png, let image = CGImageSourceCreateImageAtIndex(source, 0, nil), write(image, .png, 1, to: out) { return ready(out, type) }
        }
        return ready(out, try redraw(source, info, to: out, name))
    }

    /// 拍摄地点、机型这些一概不带，像素一个不动。
    private static func strip(_ source: CGImageSource, to out: URL) -> Bool {
        guard let copy = CGImageDestinationCreateWithURL(out as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else { return false }
        let options: [CFString: Any] = [kCGImageDestinationMetadata: CGImageMetadataCreateMutable(), kCGImageDestinationMergeMetadata: false]
        return CGImageDestinationCopyImageSource(copy, source, options as CFDictionary, nil)
    }

    /// 转正、重画。先降一点画质，再不行才缩小：截图里的字最怕缩。
    private static func redraw(_ source: CGImageSource, _ info: [CFString: Any], to out: URL, _ name: String) throws -> UTType {
        let index = CGImageSourceGetPrimaryImageIndex(source)
        let width = info[kCGImagePropertyPixelWidth] as? Double ?? 4096, height = info[kCGImagePropertyPixelHeight] as? Double ?? 4096
        var scale = min(1, (pixels / (width * height)).squareRoot())
        for _ in 0..<8 {
            let done: UTType? = try autoreleasepool {
                guard let image = draw(source, index, side: Int((max(width, height) * scale).rounded())) else { throw Refused("「\(name)」读不出来，没加上") }
                if isClear(image) { return write(image, .png, 1, to: out) ? .png : nil }
                return [0.9, 0.8, 0.7].contains { write(image, .jpeg, $0, to: out) } ? .jpeg : nil
            }
            if let done { return done }
            scale *= 0.75
        }
        throw tooBig(name, imageLimit)
    }

    private static func draw(_ source: CGImageSource, _ index: Int, side: Int) -> CGImage? {
        CGImageSourceCreateThumbnailAtIndex(source, index, [
            kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: side, kCGImageSourceShouldCacheImmediately: true,
        ] as CFDictionary)
    }

    private static func write(_ image: CGImage, _ type: UTType, _ quality: Double, to out: URL) -> Bool {
        guard let file = CGImageDestinationCreateWithURL(out as CFURL, type.identifier as CFString, 1, nil) else { return false }
        CGImageDestinationAddImage(file, image, [kCGImageDestinationLossyCompressionQuality: quality, kCGImageDestinationOptimizeColorForSharing: true] as CFDictionary)
        return CGImageDestinationFinalize(file) && size(out) <= imageLimit
    }

    /// 真有透明的地方。截图多半带着透明通道，却处处不透明。
    private static func isClear(_ image: CGImage) -> Bool {
        guard ![.none, .noneSkipFirst, .noneSkipLast].contains(image.alphaInfo),
              let context = CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: image.width, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.alphaOnly.rawValue) else { return false }
        context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        guard let data = context.data else { return false }
        return UnsafeRawBufferPointer(start: data, count: image.width * image.height).contains { $0 < 255 }
    }

    static func size(_ file: URL) -> Int {
        (try? FileManager.default.attributesOfItem(atPath: file.path(percentEncoded: false))[.size] as? Int) ?? 0
    }

    /// 缩略图，短边 `side` 像素，铺得满一个方块。只解这么大，不把原图整张放进内存。
    @concurrent static func thumbnail(_ file: URL, side: Double) async -> CGImage? {
        guard let source = CGImageSourceCreateWithURL(file as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary) else { return nil }
        let index = CGImageSourceGetPrimaryImageIndex(source), info = CGImageSourceCopyPropertiesAtIndex(source, index, nil) as? [CFString: Any] ?? [:]
        let width = info[kCGImagePropertyPixelWidth] as? Double ?? side, height = info[kCGImagePropertyPixelHeight] as? Double ?? side
        return draw(source, index, side: Int(min(side * max(width, height) / max(1, min(width, height)), 3000)))
    }

    /// 挑中的每一份各占一个文件夹，处理出来的也在里面：用完整个删掉。
    private static let picked = AttachmentFiles.root.appending(path: "picked")
    static func folder() throws -> URL {
        let made = picked.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: made, withIntermediateDirectories: true)
        return made
    }
    /// 写进一个新的文件夹；没写成，不留下半截。
    static func put(_ name: String, _ write: (URL) throws -> Void) throws -> URL {
        let place = try folder().appending(path: name)
        do { try write(place) } catch { discard(place); throw error }
        return place
    }
    static func discard(_ file: URL) {
        let inside = file.standardizedFileURL.pathComponents, base = picked.standardizedFileURL.pathComponents
        guard inside.count > base.count + 1, Array(inside.prefix(base.count)) == base else { return }
        try? FileManager.default.removeItem(at: picked.appending(path: inside[base.count]))
    }

    /// 挑中的那一份拷进来：原来的位置只在这一会儿让读。
    static func take(_ picked: URL, photo: Bool, named name: String? = nil) throws -> URL {
        let scoped = picked.startAccessingSecurityScopedResource()
        defer { if scoped { picked.stopAccessingSecurityScopedResource() } }
        let name = name ?? picked.lastPathComponent
        var result = Result<URL, any Error>.failure(CocoaError(.fileReadUnknown))
        var missed: NSError?
        // 在 iCloud 上、还没下到手机的，这一下会把它下下来。
        NSFileCoordinator().coordinate(readingItemAt: picked, options: .withoutChanges, error: &missed) { found in
            result = Result {
                let facts = try found.resourceValues(forKeys: [.isDirectoryKey, .contentTypeKey])
                if facts.isDirectory == true { throw Refused("「\(name)」是文件夹，压缩成一个文件再加") }
                // 图片会压小，先不拦；别的多大就是多大，不用拷一遍才知道。
                if !photo, facts.contentType?.conforms(to: .image) != true, size(found) > fileLimit { throw tooBig(name, fileLimit) }
                return try put(name) { try FileManager.default.copyItem(at: found, to: $0) }
            }
        }
        if let missed { throw missed }
        return try result.get()
    }
}
