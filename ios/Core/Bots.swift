import Foundation
import Observation

/// 「看过没有」的记录，跟电脑上是同一份（shared/src/task-reads.ts）：看过的那一轮不早于此刻的这一轮，就算看过。
struct ReadMark: Codable, Sendable, Equatable {
    var event: String
    /// 那一轮的时刻，毫秒。
    var round: Double

    /// `at` 是回合账上说完的时刻，电脑给的原样。
    init?(_ kind: String, _ at: String?) {
        guard let at, let date = Instant.parse(at) else { return nil }
        event = "\(kind):\(at)"
        round = (date.timeIntervalSince1970 * 1000).rounded()
    }
}

struct ReadBook: Decodable, Sendable {
    /// 电脑认的「这是谁的那份」，写的时候原样带回去。
    var owner: String
    /// 每写一次加一：先发后到的旧回执认它。
    var rev: Int
    var reads: [String: ReadMark]
}

/// 这台电脑上自己名下的 Bot：在不在干活、说完了看没看过。老电脑没有这回事，就是一个都没有。
@MainActor @Observable
final class Bots {
    private(set) var list: [Bot] = []
    /// 问到过没有。没问到之前，空的不等于「没有 Bot」。
    private(set) var loaded = false
    /// 对话本身那几条任务，单取才有；它们不进任务列表。
    private var talks: [String: TaskItem] = [:]
    private var book: ReadBook?
    /// 在这部手机上看到了哪一轮。
    private var seen: [String: ReadMark] = [:]
    /// 话里提到、列表里却没有的那几条任务；nil = 不在了或看不到。
    private(set) var strays: [String: TaskItem?] = [:]

    @ObservationIgnored private let api: API
    @ObservationIgnored private let clock: Clock
    @ObservationIgnored private var listed = 0
    @ObservationIgnored private var landed: [String: Int] = [:]
    @ObservationIgnored private var unsent: [String: ReadMark] = [:]
    @ObservationIgnored private var running: Task<Void, Never>?
    @ObservationIgnored private var again = false
    @ObservationIgnored private var sending = false
    /// 上回问已读记录时亮着的是哪几颗，又过了几轮。
    @ObservationIgnored private var asked: (lit: [String: Double], rounds: Int) = ([:], 0)

    init(api: API, clock: Clock) {
        self.api = api
        self.clock = clock
    }

    func bot(_ id: String) -> Bot? { list.first { $0.id == id } }
    /// `task` 是谁的对话。
    func bot(talking task: String) -> Bot? { list.first { $0.taskId == task } }
    func talk(_ id: String) -> TaskItem? { talks[id] }
    /// 画得到的那几张脸：自己的 Bot，和任务上写着「谁派的」的。
    func faces(_ tasks: [TaskItem]) -> Set<BotAvatar>? {
        loaded ? Set(list.compactMap(\.avatar) + tasks.compactMap { $0.dispatchedByBot?.avatar }) : nil
    }

    // MARK: 两颗点

    /// 在干活的：自己正在答，或者派出去的任务还有在跑的（web/src/workspace/railModel.ts 的 busyBots）。
    func busy(among tasks: [TaskItem]) -> Set<String> {
        let owners = Dictionary(list.map { ($0.taskId, $0.id) }) { $1 }
        var busy = Set(list.filter { let status = status($0); return status == .running || status == .queued }.map(\.id))
        let mine = tasks.filter { !$0.archived && $0.dispatchedBy.map { owners[$0] != nil } == true }
        guard !mine.isEmpty else { return busy }
        let workers = Dictionary(grouping: tasks.filter { $0.parentId != nil }, by: { $0.parentId! })
        for task in mine where task.isMoving(workers: workers[task.id] ?? []) { busy.insert(owners[task.dispatchedBy!]!) }
        return busy
    }

    /// 对话开着的时候单取的那份更新得勤，谁后读到听谁的。
    private func status(_ bot: Bot) -> TaskStatus {
        if let talk = talks[bot.taskId], landed[bot.taskId, default: 0] > listed { talk.status } else { bot.conversationStatus }
    }

    /// 说完了、哪儿都还没看过的。已读记录还没问到时不知道，不亮。
    func isUnread(_ bot: Bot) -> Bool {
        guard let book, let mark = ReadMark("bot-reply", bot.lastReplyAt) else { return false }
        return max(book.reads[bot.taskId]?.round ?? -1, seen[bot.taskId]?.round ?? -1) < mark.round
    }

    /// 正文摆在人眼前了，摆到的是 `through` 那一刻说完的那一轮。
    func saw(_ task: String, through at: String) {
        guard let mark = ReadMark("bot-seen", at), max(book?.reads[task]?.round ?? -1, seen[task]?.round ?? -1) < mark.round else { return }
        seen[task] = mark
        unsent[task] = mark
        Task { await send() }
    }

    // MARK: 拉

    /// 随列表一轮轮拉。上一趟还没回来就不叠着问，等它回来再补一趟。没拉成留着手上的，下一轮再拉。
    func refresh() async {
        again = true
        if running == nil {
            running = Task {
                while again {
                    again = false
                    await pull()
                    if !unsent.isEmpty { await send() } else { await readUp() }
                }
                running = nil
            }
        }
        await running?.value
    }

    /// 正在问的那一趟问完。
    func settled() async { await running?.value }

    private func pull() async {
        let turn = clock.tick()
        do { land(try await api.bots(), turn) } catch {
            // 电脑或 Hub 还不认识 Bot。
            if error is NotNavi || [403, 404].contains((error as? APIError)?.status) { land([], turn) }
        }
    }

    private func land(_ found: [Bot], _ turn: Int) {
        listed = turn
        if !loaded { loaded = true }
        if list != found { list = found }
    }

    /// 已读记录可能有几百条，只在用得上时问：头一回，又亮了一颗，或者有一颗一直亮着（多半会在电脑上看掉）。
    private func readUp() async {
        guard !list.isEmpty else { return }
        let lit = Dictionary(list.filter(isUnread).map { ($0.taskId, ReadMark("bot-reply", $0.lastReplyAt)!.round) }) { $1 }
        if book != nil {
            if lit.isEmpty { asked = ([:], 0); return }
            asked.rounds += 1
            if lit == asked.lit, asked.rounds < 3 { return }
        }
        asked = (lit, 0)
        if let found = try? await api.taskReads() { take(found) }
    }

    private func take(_ found: ReadBook) {
        if let book, book.owner == found.owner, found.rev < book.rev { return }
        book = found
    }

    /// 没送到的留着，下一轮再送。
    private func send() async {
        guard !sending else { return }
        sending = true
        defer { sending = false }
        while !unsent.isEmpty {
            if book == nil, let found = try? await api.taskReads() { take(found) }
            guard let owner = book?.owner else { return }
            let batch = unsent
            do { take(try await api.saw(owner: owner, batch)) } catch {
                // 换了人：先弄清是谁的再说。
                if (error as? APIError)?.status == 409 { book = nil }
                return
            }
            unsent = unsent.filter { $0.value.round > batch[$0.key]?.round ?? -1 }
        }
    }

    // MARK: 单条任务

    /// 收下单取到的一条对话；不是对话的不收，回 nil。`turn` 是哪一刻读的。
    func put(_ task: TaskItem, read turn: Int) -> Bool? {
        guard task.botId != nil else { return nil }
        guard turn > landed[task.id, default: 0] else { return false }
        landed[task.id] = turn
        if talks[task.id] != task { talks[task.id] = task }
        return true
    }

    func drop(_ id: String, read turn: Int) {
        guard talks[id] != nil, turn > landed[id, default: 0] else { return }
        landed[id] = turn
        talks[id] = nil
    }

    /// 把 `ids` 里列表没有的单独问来。没问到的下回再问。
    func seek(_ ids: Set<String>, besides tasks: [TaskItem]) async {
        let missing = ids.subtracting(tasks.map(\.id)).filter { strays[$0] == nil }
        for id in missing {
            do {
                var task = try await api.task(id).item
                task.body = nil
                strays[id] = .some(task)
            } catch let error as APIError where error.status == 404 || error.status == 403 { strays[id] = .some(nil) } catch {}
        }
    }
}

/// 话里提到的一条任务，此刻知道多少。
enum Mention {
    case task(TaskItem)
    /// 删了，或者看不到。
    case gone
    case asking
}

extension Desk {
    func mention(_ id: String) -> Mention {
        if let task = task(id) { return .task(task) }
        guard let stray = bots.strays[id] else { return .asking }
        return stray.map(Mention.task) ?? .gone
    }
}

/// 派出去的任务，按天。
@MainActor @Observable
final class BotDays {
    private(set) var days: [BotDay] = []
    private(set) var loaded = false
    private(set) var problem: String?
    @ObservationIgnored private var reads = Reads()
    @ObservationIgnored private let id: String
    @ObservationIgnored private let desk: Desk

    init(bot id: String, desk: Desk) {
        self.id = id
        self.desk = desk
    }

    func load() async {
        let turn = reads.begin()
        do {
            let found = try await desk.api.dispatched(by: id)
            guard reads.land(turn) else { return }
            if days != found { days = found }
            loaded = true
            problem = nil
        } catch {
            guard !Task.isCancelled, !(error is CancellationError), reads.land(turn) else { return }
            // 断线那一句顶上已经在说。
            problem = desk.trouble == nil ? "没读到：\(error.said)" : nil
        }
    }

    /// 状态跟着列表走，列表里没有的照问来的那一份。
    func rows(_ day: BotDay) -> [TaskItem] {
        day.tasks.map { desk.task($0.id) ?? $0 }.filter { !$0.archived }
    }
}
