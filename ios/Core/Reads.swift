import Foundation

/// 一份东西的读和写谁更新。应答到的先后不作数，只认发出去的先后；手上刚办成的一件事，盖过它之前发出去的所有读取。
struct Reads {
    private(set) var issued = 0
    private var settled = 0

    /// 要去读了；回来时拿这个号问 `land`。
    mutating func begin() -> Int {
        issued += 1
        return issued
    }

    /// 这一趟读到的还作数吗；作数就算落定。
    mutating func land(_ turn: Int) -> Bool {
        guard turn > settled else { return false }
        settled = turn
        return true
    }

    /// 刚改成了：还在途的读取看不到它，回来了也不算。
    mutating func wrote() { settled = issued }
}

/// 一份名单里每一条各自是什么时候定下的：整份会拉，单条也会拉、会改，几样叠在一起时每一条都留最新的那一份。
struct Ledger {
    private var whole = 0
    private var each: [String: Int] = [:]

    /// `turn` 那一刻读到（或改成）的这一条，比手上的新吗。
    mutating func land(_ id: String, _ turn: Int) -> Bool {
        guard turn > max(whole, each[id] ?? 0) else { return false }
        each[id] = turn
        return true
    }

    /// 正在改这一条：改完之前读到的都不收。
    mutating func hold(_ id: String) { each[id] = .max }

    /// 改完了（或没改成）。`turn` 之前发出去的读取看不到结果，回来也不收；之后的照常。
    mutating func release(_ id: String, _ turn: Int) { each[id] = turn }

    /// `turn` 那一刻读到的整份并进来。这之后单独定下的那几条（包括删掉的）听它们自己的；整份都过时了回 nil。
    mutating func merge<Item: Identifiable>(_ found: [Item], into held: [Item], _ turn: Int) -> [Item]? where Item.ID == String {
        guard turn > whole else { return nil }
        whole = turn
        each = each.filter { $0.value > turn }
        guard !each.isEmpty else { return found }
        let newer = held.filter { each[$0.id] != nil }
        let known = Set(found.map(\.id))
        return newer.filter { !known.contains($0.id) }
            + found.compactMap { item in each[item.id] == nil ? item : newer.first { $0.id == item.id } }
    }
}
