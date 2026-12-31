import Foundation

/// 电脑上给项目设的头像。形状、校验和默认值同 shared/src/project-avatar.ts，scripts/test-core.mjs 拿同一批值对两边的答案。
/// 认不出的（电脑比手机新）当默认：仓库图标，没有就画首字母。
enum ProjectAvatar: Sendable, Hashable {
    enum Look: String, Decodable, Sendable { case tint, outline, serif, mono }
    enum Pattern: String, Decodable, Sendable { case bauhaus, marble, pixel, ring }

    case repo
    /// `text` 是 nil 用项目名首字母；`tone` 是 nil 按项目 id 算一个。
    case letter(Look, text: String?, tone: Int?)
    case icon(Look, name: String, tone: Int?)
    case emoji(String)
    case pattern(Pattern, seed: UInt32)
    case upload(file: String)

    static let toneCount = 7

    /// 项目名第一个字，拉丁字母转大写。
    static func initial(_ name: String) -> String { name.trimmed.first.map { $0.uppercased() } ?? "P" }

    static func hash(_ value: String) -> UInt32 { value.unicodeScalars.reduce(0) { $0 &* 31 &+ UInt32($1.utf16.first!) } }

    /// 没自己设颜色的按项目 id 算：前六个是彩色，第七个灰的只给人挑。
    func tone(_ projectId: String) -> Int {
        switch self {
        case .letter(_, _, let tone?), .icon(_, _, let tone?): tone
        default: Int(Self.hash(projectId) % 6)
        }
    }
}

extension ProjectAvatar: Decodable {
    private enum CodingKeys: CodingKey { case kind, look, text, tone, icon, emoji, pattern, seed, file }

    init(from decoder: Decoder) throws { self = (try? decoder.container(keyedBy: CodingKeys.self)).flatMap(Self.parse) ?? .repo }

    private static func parse(_ c: KeyedDecodingContainer<CodingKeys>) -> ProjectAvatar? {
        let tone = c.maybe(.tone, as: Int.self).flatMap { (0..<toneCount).contains($0) ? $0 : nil }
        switch c.maybe(.kind, as: String.self) {
        case "letter":
            guard let look = c.maybe(.look, as: Look.self), look != .mono else { return nil }
            guard let written = c.maybe(.text, as: String.self), !written.isEmpty else { return .letter(look, text: nil, tone: tone) }
            return (1...2).contains(written.trimmed.count) ? .letter(look, text: written.trimmed, tone: tone) : nil
        case "icon":
            guard let look = c.maybe(.look, as: Look.self), look == .tint || look == .mono, let name = c.maybe(.icon, as: String.self), AvatarIcons.paths[name] != nil else { return nil }
            return .icon(look, name: name, tone: tone)
        case "emoji":
            guard let emoji = c.maybe(.emoji, as: String.self)?.trimmed, emoji.count == 1, emoji.utf16.count <= 16 else { return nil }
            return .emoji(emoji)
        case "pattern":
            guard let pattern = c.maybe(.pattern, as: Pattern.self), let seed = c.maybe(.seed, as: UInt32.self) else { return nil }
            return .pattern(pattern, seed: seed)
        case "upload":
            guard let file = c.maybe(.file, as: String.self), !file.contains(where: { "/\\".contains($0) }) else { return nil }
            return .upload(file: file)
        default: return nil
        }
    }
}

/// 头像要的那张图：仓库里找到的，或者上传的。图换了，版本号就换。
struct AvatarImage: Sendable, Hashable {
    enum Source: String, Sendable { case repo, upload }
    var source: Source
    var version: String
}

extension Project {
    var avatarImage: AvatarImage? {
        switch avatar {
        case .upload(let file): AvatarImage(source: .upload, version: file)
        case .repo: repoIcon.map { AvatarImage(source: .repo, version: $0) }
        default: nil
        }
    }
}
