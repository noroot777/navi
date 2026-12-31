import Foundation
import Observation

/// 一份草稿带着的附件。挑好就开始传，传完才能跟着发出去。跟字一样放在 `Drafts` 里：离开这一页照样传，回来还在。
@MainActor @Observable
final class Tray {
    enum State: Equatable, Sendable {
        case waiting, sending(Double), failed(String)
        /// 传上去了，在电脑上的位置。
        case ready(String)
    }

    struct Item: Identifiable, Equatable, Sendable {
        var id = UUID().uuidString
        var name: String
        var image: Bool
        /// 手机上的原件，归这份草稿：发出去、去掉、丢掉草稿才删。从待发送里撤回来的没有，要看就去电脑上取。
        var file: URL?
        var state = State.waiting

        var path: String? { if case .ready(let path) = state { path } else { nil } }
        var failure: String? { if case .failed(let why) = state { why } else { nil } }
    }

    /// 挑中了、还没拿到手的一份。
    struct Pick: Sendable {
        var name: String
        var photo: Bool
        var load: @Sendable () async throws -> URL
    }

    private(set) var items: [Item] = []
    /// 收不下的那几份，为什么。
    private(set) var refused: [String] = []
    /// 都传完了，可以跟着发。
    var settled: Bool { items.allSatisfy { $0.path != nil } }
    var isEmpty: Bool { items.isEmpty }
    var paths: [String] { items.compactMap(\.path) }

    /// 写在附件底下的那句话：哪几份没加上、没传上。
    var trouble: String? {
        let said = refused + items.compactMap { item in item.failure.map { "「\(item.name)」没传上：\($0)" } }
        return said.isEmpty ? nil : said.joined(separator: "\n")
    }

    @ObservationIgnored private var picks: [String: Pick] = [:]
    @ObservationIgnored private var made: [String: Picture.Ready] = [:]
    @ObservationIgnored private var flights: [String: Task<Uploaded, any Error>] = [:]
    // 一份份来：同时解好几张大图，内存吃不消。备好一份就传一份，后面的接着备。
    @ObservationIgnored private var lastPrepare: Task<Void, Never>?
    @ObservationIgnored private var lastUpload: Task<Void, Never>?

    @discardableResult
    func add(_ chosen: [Pick], to desk: Desk) -> Task<Void, Never>? {
        refused = []
        let made = chosen.map { Item(name: $0.name, image: $0.photo) }
        for (item, pick) in zip(made, chosen) { picks[item.id] = pick }
        items += made
        made.forEach { line(up: $0.id, desk) }
        return lastUpload
    }

    @discardableResult
    func retry(_ id: String, to desk: Desk) -> Task<Void, Never>? {
        guard let at = items.firstIndex(where: { $0.id == id }), items[at].failure != nil else { return nil }
        items[at].state = .waiting
        line(up: id, desk)
        return lastUpload
    }

    /// 没挑成，写在附件底下。
    func refuse(_ why: String) { refused = [why] }

    func remove(_ id: String) {
        flights[id]?.cancel()
        drop(id)
        refused = []
    }

    private func drop(_ id: String) {
        picks[id] = nil
        made[id] = nil
        Self.release(items.filter { $0.id == id })
        items.removeAll { $0.id == id }
    }

    /// 草稿不要了：在传的断掉，原件删掉。
    func clear() { items.map(\.id).forEach(remove) }

    /// 这几份不再是谁的草稿：删掉手机上的原件。
    static func release(_ items: [Item]) { items.compactMap(\.file).forEach(Picture.discard) }

    private func line(up id: String, _ desk: Desk) {
        let prepared = lastPrepare, uploaded = lastUpload
        let prepare = Task { await prepared?.value; await self.prepare(id) }
        lastPrepare = prepare
        lastUpload = Task { await uploaded?.value; await prepare.value; await self.upload(id, desk) }
    }

    private func update(_ id: String, _ change: (inout Item) -> Void) {
        if let at = items.firstIndex(where: { $0.id == id }) { change(&items[at]) }
    }

    private func prepare(_ id: String) async {
        guard let pick = picks[id], made[id] == nil else { return }
        do {
            let ready = try await Self.make(pick)
            guard picks[id] != nil else { return Picture.discard(ready.file) }
            made[id] = ready
            update(id) { $0.name = ready.name; $0.image = ready.image; $0.file = ready.file }
        } catch let error as Picture.Refused {
            guard picks[id] != nil else { return }
            drop(id)
            refused.append(error.text)
        } catch { update(id) { $0.state = .failed(error.said) } }
    }

    @concurrent private static func make(_ pick: Pick) async throws -> Picture.Ready {
        let picked = try await pick.load()
        do { return try Picture.prepare(picked, photo: pick.photo) } catch { Picture.discard(picked); throw error }
    }

    private func upload(_ id: String, _ desk: Desk) async {
        guard let ready = made[id], items.contains(where: { $0.id == id && $0.state == .waiting }) else { return }
        update(id) { $0.state = .sending(0) }
        let flight = Task { [api = desk.api] in
            try await api.upload(ready) { part in
                Task { @MainActor in self.update(id) { if case .sending(let before) = $0.state, part > before { $0.state = .sending(part) } } }
            }
        }
        flights[id] = flight
        defer { flights[id] = nil }
        do {
            let uploaded = try await flight.value
            await desk.learnUploads()
            await desk.files.keep(ready.file, as: AttachedFile(uploaded.path, uploads: desk.uploads))
            update(id) { $0.state = .ready(uploaded.path) }
            picks[id] = nil
            made[id] = nil
        } catch { update(id) { $0.state = .failed(error.said) } }
    }

    // MARK: 发出去、放回来

    /// 跟着这一句走了。原件先留着，没发成还要放回来；发成了用 `release`。
    func take() -> [Item] {
        defer { items = []; refused = [] }
        return items
    }

    /// 没发成，或者从待发送里撤回来：排在后来又加的前面，同一份只留一个。
    func putBack(_ back: [Item]) {
        let paths = Set(back.compactMap(\.path)), twice = items.filter { $0.path.map(paths.contains) == true }
        Self.release(twice)
        items = back + items.filter { !twice.contains($0) }
    }

    func putBack(_ paths: [String], from desk: Desk) {
        putBack(paths.map { path in
            let file = AttachedFile(path, uploads: desk.uploads)
            return Item(name: file.name, image: file.image, state: .ready(path))
        })
    }
}
