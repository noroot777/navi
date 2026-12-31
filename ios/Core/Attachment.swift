import CoreGraphics
import Foundation

/// 正文里那段附件清单（服务端 attachmentsPrompt 写的）摘出来。规则同 shared/src/attachments.ts，
/// scripts/test-core.mjs 拿同一批正文对两边的结果。
enum AttachmentText {
    static func parse(_ text: String) -> (body: String, paths: [String]) {
        let lines = Transcript.lines(text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n"))
        var body: [Substring] = [], paths: [String] = []
        var index = 0
        while index < lines.count {
            defer { index += 1 }
            guard isHeader(lines[index]) else { body.append(lines[index]); continue }
            var cursor = index + 1
            while cursor < lines.count, lines[cursor].trimmed.isEmpty { cursor += 1 }
            var block: [String] = []
            while cursor < lines.count, let path = path(lines[cursor]) { block.append(path); cursor += 1 }
            if block.isEmpty { body.append(lines[index]); continue }
            paths += block
            index = cursor - 1
        }
        return (body.joined(separator: "\n").trimmed, paths)
    }

    private static func isHeader(_ line: Substring) -> Bool {
        let line = line.trimmed
        return line.hasPrefix("[用户附带的文件") && line.hasSuffix("]") && !line.dropLast().contains("]")
    }

    private static func path(_ line: Substring) -> String? {
        let line = line.trimmed
        guard line.first == "-", line.dropFirst().first?.isWhitespace == true else { return nil }
        return line.dropFirst().trimmed
    }
}

/// 一份附件给人看的样子，同 shared/src/attachments.ts 的 attachmentFile。
struct AttachedFile: Codable, Equatable, Sendable {
    var name: String
    /// 去 `/uploads/` 底下取它时报的文件名；不在电脑的附件目录里就取不到，只写个名字。
    var uploaded: String?
    var image: Bool

    init(_ path: String, uploads root: String?) {
        let path = path.trimmed.replacing("\\", with: "/")
        let last = path.split(separator: "/").last.map(String.init) ?? path
        let bare = last.replacing(/^[A-Za-z0-9_\-]{12}-/, with: "")
        let rest = root.flatMap { Self.below(path, $0) }
        let found = if let rest, !rest.isEmpty, !rest.contains("/") { rest }
            else { path.wholeMatch(of: /(?:[A-Za-z]:)?(?:\/.*)?\/data\/uploads\/([^\/]+)/).map { String($0.1) } }
        name = bare.isEmpty ? last : bare
        uploaded = found.flatMap { $0 == "." || $0 == ".." ? nil : $0 }
        image = uploaded.map(Self.isPicture) ?? false
    }

    static func isPicture(_ name: String) -> Bool { name.contains(/(?i)\.(?:avif|bmp|gif|jpe?g|png|svg|webp)$/) }

    /// 盘符和 UNC 是 Windows 路径，不分大小写。
    private static func below(_ path: String, _ root: String) -> String? {
        func tidy(_ text: String) -> String { text.trimmed.replacing("\\", with: "/").replacing(/\/+$/, with: "") }
        let path = tidy(path), root = tidy(root) + "/"
        let loose = root.prefixMatch(of: /[A-Za-z]:\//) != nil || root.hasPrefix("//")
        guard loose ? path.lowercased().hasPrefix(root.lowercased()) : path.hasPrefix(root) else { return nil }
        return String(path.dropFirst(root.count))
    }
}

/// 取回来看过的附件，在临时目录里留一份，缩略图留在内存里。上传时起的名字里带编号，同名就是同一份，取过不再取。
///
/// 每个 `Desk` 一份，各用各的目录，`Desk` 不在了就跟着删：换一台电脑、换一个人登录就是新的一份，别处看过的不会冒充这里的。
/// 只是看的缓存，丢了再取。草稿要发的原件不在这里，归 `Tray`。
actor AttachmentFiles {
    /// 这台手机上附件的全部落脚处，看过的和草稿里的都在；草稿一起不要的时候（断开、下次打开应用）才整个删掉。
    static let root = FileManager.default.temporaryDirectory.appending(path: "attachments")
    static func forget() { try? FileManager.default.removeItem(at: root) }

    /// 电脑说没有，或者不让看。
    struct Gone: Error {}

    private let folder = AttachmentFiles.root.appending(path: "seen").appending(path: UUID().uuidString)
    /// NSCache 自己管加锁。
    private nonisolated(unsafe) let small = NSCache<NSString, CGImage>()
    private var flights: [String: Task<URL, any Error>] = [:]
    private var gone: Set<String> = []

    init() { small.countLimit = 200 }
    deinit { try? FileManager.default.removeItem(at: folder) }

    /// 文件名写成给人看的那个：系统的预览拿它当标题。
    private nonisolated func place(_ file: AttachedFile, _ uploaded: String) -> URL { folder.appending(path: uploaded).appending(path: file.name) }

    nonisolated func held(_ file: AttachedFile) -> URL? {
        guard let place = file.uploaded.map({ place(file, $0) }), FileManager.default.fileExists(atPath: place.path(percentEncoded: false)) else { return nil }
        return place
    }

    func get(_ file: AttachedFile, _ api: API) async throws -> URL {
        guard let uploaded = file.uploaded, !gone.contains(uploaded) else { throw Gone() }
        if let held = held(file) { return held }
        if let flight = flights[uploaded] { return try await flight.value }
        let place = place(file, uploaded)
        let flight = Task {
            let data = try await api.uploaded(uploaded)
            try FileManager.default.createDirectory(at: place.deletingLastPathComponent(), withIntermediateDirectories: true)
            #if os(iOS)
            try data.write(to: place, options: [.atomic, .completeFileProtection])
            #else
            try data.write(to: place, options: .atomic)
            #endif
            return place
        }
        flights[uploaded] = flight
        defer { flights[uploaded] = nil }
        do { return try await flight.value } catch let error as APIError where error.status == 404 || error.status == 403 {
            gone.insert(uploaded)
            throw Gone()
        }
    }

    /// 一张图：原件，和缩小了的样子。解不开的（SVG、坏了、后缀写错了）没有样子，原件照样打得开。
    struct Look: Sendable {
        var original: URL
        var small: CGImage?
    }

    /// 看过的，当场就有。
    nonisolated func drawn(_ file: AttachedFile?) -> CGImage? { (file?.uploaded).flatMap { small.object(forKey: $0 as NSString) } }

    /// 手机上有就用手机上的，没有就去电脑上取。
    func look(_ file: AttachedFile?, local: URL?, _ api: API) async throws -> Look? {
        let original: URL
        if let local, FileManager.default.fileExists(atPath: local.path(percentEncoded: false)) { original = local }
        else if let file { original = try await get(file, api) } else { return nil }
        if let drawn = drawn(file) { return Look(original: original, small: drawn) }
        let made = await Picture.thumbnail(original, side: 300)
        if let made, let uploaded = file?.uploaded { small.setObject(made, forKey: uploaded as NSString) }
        return Look(original: original, small: made)
    }

    /// 刚从这台手机传上去的，留一份，不用再取一遍。原件不动。
    func keep(_ local: URL, as file: AttachedFile) {
        guard let place = file.uploaded.map({ place(file, $0) }) else { return }
        try? FileManager.default.createDirectory(at: place.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? FileManager.default.copyItem(at: local, to: place)
    }
}
