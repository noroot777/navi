import Foundation

// 手机上的版本常常比电脑旧：多出来的字段不管，认不出的取值落到 fallback，一条读不懂不连累整张列表。

protocol TolerantEnum: RawRepresentable, Codable, Sendable where RawValue == String {
    static var fallback: Self { get }
}

extension TolerantEnum {
    init(from decoder: Decoder) throws {
        self = Self(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? Self.fallback
    }
}

extension KeyedDecodingContainer {
    /// 没有、是 null、形状不对，都当没有。
    func maybe<T: Decodable>(_ key: Key, as type: T.Type = T.self) -> T? {
        (try? decodeIfPresent(T.self, forKey: key)) ?? nil
    }

    func flag(_ key: Key) -> Bool { maybe(key) ?? false }

    func date(_ key: Key) -> Date? { maybe(key, as: String.self).flatMap(Instant.parse) }

    func list<T: Decodable>(_ key: Key, of type: T.Type = T.self) -> [T] {
        maybe(key, as: Lossy<T>.self)?.items ?? []
    }
}

/// 逐条解，解不出来的那条跳过。
struct Lossy<T: Decodable>: Decodable {
    let items: [T]

    private struct Skip: Decodable {}

    init(from decoder: Decoder) throws {
        var rows = try decoder.unkeyedContainer()
        var items: [T] = []
        while !rows.isAtEnd {
            if let row = try? rows.decode(T.self) { items.append(row) } else { _ = try rows.decode(Skip.self) }
        }
        self.items = items
    }
}

extension Lossy: Sendable where T: Sendable {}
