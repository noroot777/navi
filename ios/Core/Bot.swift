import Foundation

/// Bot 的头像：按种子拼的一张脸，或者上传的图。形状同 shared/src/bot.ts。
enum BotAvatar: Sendable, Hashable {
    case seed(String)
    case upload(file: String)
}

extension BotAvatar: Decodable {
    private enum CodingKeys: CodingKey { case kind, seed, file }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        switch try c.decode(String.self, forKey: .kind) {
        case "seed": self = .seed(try c.decode(String.self, forKey: .seed))
        case "upload": self = .upload(file: try c.decode(String.self, forKey: .file))
        default: throw DecodingError.dataCorruptedError(forKey: .kind, in: c, debugDescription: "没见过的头像")
        }
    }
}

/// 一个 Bot（`GET /bots`，只给自己名下的）。对话就是 `taskId` 那条任务。
struct Bot: Decodable, Sendable, Hashable, Identifiable {
    var id: String
    var name: String
    /// 认不出的（电脑比手机新）是 nil，画名字头一个字。
    var avatar: BotAvatar?
    var taskId: String
    var conversationStatus: TaskStatus
    /// 最后一次说完一轮的时刻，电脑给的原样。
    var lastReplyAt: String?

    enum CodingKeys: CodingKey { case id, name, avatar, taskId, conversationStatus, lastReplyAt }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        taskId = try c.decode(String.self, forKey: .taskId)
        name = c.maybe(.name) ?? ""
        avatar = c.maybe(.avatar)
        conversationStatus = c.maybe(.conversationStatus) ?? .unknown
        lastReplyAt = c.maybe(.lastReplyAt)
    }
}

/// 一条任务是哪个 Bot 派的。多人时也看得到别人的 Bot 派的；`label` 已经带上了是谁的。
struct BotSource: Decodable, Sendable, Hashable {
    var botId: String
    var name: String
    var label: String
    var avatar: BotAvatar?
    var deleted: Bool

    enum CodingKeys: CodingKey { case botId, name, label, avatar, deleted }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        botId = try c.decode(String.self, forKey: .botId)
        name = c.maybe(.name) ?? ""
        label = c.maybe(.label) ?? name
        avatar = c.maybe(.avatar)
        deleted = c.flag(.deleted)
    }
}

/// 某一天派出去的那几条，新的在前。
struct BotDay: Decodable, Sendable, Equatable, Identifiable {
    /// 电脑那边的日期，YYYY-MM-DD。
    var day: String
    var tasks: [TaskItem]
    var id: String { day }

    enum CodingKeys: CodingKey { case day, tasks }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        day = try c.decode(String.self, forKey: .day)
        tasks = c.list(.tasks)
    }

    /// 今天、昨天、几月几日；跨年带上年份。
    func label(now: Date = .now, calendar: Calendar = .current) -> String {
        let parts = day.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return day }
        func same(_ date: Date?) -> Bool {
            guard let date else { return false }
            let at = calendar.dateComponents([.year, .month, .day], from: date)
            return [at.year, at.month, at.day] == parts.map(Optional.some)
        }
        if same(now) { return "今天" }
        if same(calendar.date(byAdding: .day, value: -1, to: now)) { return "昨天" }
        let year = parts[0] == calendar.component(.year, from: now) ? "" : "\(parts[0])年"
        return "\(year)\(parts[1])月\(parts[2])日"
    }
}

extension BotFaces {
    private static let backgrounds = ["#b6e3f4", "#c0aede", "#d1d4f9", "#ffd5dc", "#ffdfbf", "#c9ecd9", "#f4e3b6", "#e3e3ea"]

    /// 按种子拼一张脸。拼法同 web/src/bot/avatarCompose.ts、botAvatar.ts：同一个种子两边是同一张，正好是某张底稿的名字就用那张。
    static func svg(seed: String) -> String {
        let seed = seed.lowercased()
        if let original = all.first(where: { $0.name == seed }) { return original.whole }
        var dice = AvatarArt.Dice(state: seed.unicodeScalars.reduce(2_166_136_261) { ($0 ^ UInt32($1.utf16.first!)) &* 16_777_619 })
        func pick<T>(_ list: [T]) -> T { list[Int(dice.next() * Double(list.count))] }
        // 掷骰子的先后就是规则的一部分：先一个部位一个部位挑，最后才是底色。
        let body = (0..<all.map(\.parts.count).min()!).map { pick(all).parts[$0] }.joined()
        return ##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1744 1744" fill="none"><mask id="m"><rect width="1744" height="1744" fill="#fff"/></mask><g mask="url(#m)"><rect fill=""##
            + pick(backgrounds) + ##"" width="1744" height="1744"/>"## + body + "</g></svg>"
    }
}
