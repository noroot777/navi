import Foundation
import Observation

/// 一条任务的审查：历轮的结论，和能对它做的那几件事（派、约、取消预约、按意见修复）。跟着 `Desk` 活，离开任务页再回来
/// 还是同一个：没等到回音的那一件接着问，没派成的那一份接着填。
@MainActor @Observable
final class ReviewBoard {
    let id: String
    let api: API
    private weak var desk: Desk?

    private(set) var rounds: [ReviewRound] = []
    /// 审查记录没读全的原因；读到的那些照样摆着。
    private(set) var problem: String?
    /// 只有自由工作流的任务有；还没读到也是 nil。
    private(set) var runs: ReviewRuns?
    var hold = TaskHold()

    /// 正等着电脑回音的那一件。同一时间只有一件，没回音之前别的都不接。
    private(set) var sending: Sending?
    /// 派出去、约上了几回。
    private(set) var landed = 0
    /// 没办成的那一件和原因，说过就清掉。表单开着就写在表单上，不然弹出来说。
    var said: Notice?

    enum Act: Sendable {
        case dispatch, reserve, cancel, repair
        var missed: String {
            switch self {
            case .dispatch: "审查没派出去"
            case .reserve: "审查没约上"
            case .cancel: "预约没取消"
            case .repair: "没能开始修复"
            }
        }
    }
    struct Sending: Equatable {
        var act: Act
        var order: ReviewOrder?
        var once: API.Once
        /// 没等到回音，正拿同一个号再问。光重读一遍任务说不准：那一条可能还在路上，晚一步才办。
        var checking = false
        /// 最近一次发出去是什么时候。
        var asked: Date
    }

    @ObservationIgnored private var reads = Reads()
    /// 审查记在两处，各留各的最近一份：一处没读成，不带走另一处的。
    @ObservationIgnored private var older: OlderReviews?
    /// 没派成的那一份，和当时约着的；再打开接着填。
    @ObservationIgnored private var kept: (order: ReviewOrder, reservation: ReviewRuns.Reservation?)?
    /// 表单是照哪一版预约填的。
    @ObservationIgnored private var version: String?
    @ObservationIgnored private var asking = false
    @ObservationIgnored var clock: () -> Date = Date.init
    /// 重读任务自己那一份，由正开着的任务页接上。
    @ObservationIgnored var resync: @MainActor @Sendable () async -> Void = {}

    init(id: String, desk: Desk) {
        self.id = id
        self.desk = desk
        api = desk.api
    }

    private var isFree: Bool { desk?.task(id)?.workflowMode == "free" }
    var isRunning: Bool { rounds.contains { $0.verdict == .running } }
    var entry: ReviewEntry? { desk?.task(id).flatMap { ReviewEntry($0, hold: hold, runs: runs) } }

    /// 平时就摆着的：最近那一轮、正在审的、能修复的。别的收进「之前」。
    func isUpfront(_ round: ReviewRound) -> Bool { round.newest || round.verdict == .running || round.id == entry?.repair }

    func load() async {
        let turn = reads.begin(), free = isFree
        async let older = attempt { [api, id] in try await api.olderReviews(id) }
        async let runs = free ? attempt { [api, id] in try await api.reviewRuns(id) } : nil
        let (first, second) = await (older, runs)
        guard !Task.isCancelled, reads.land(turn) else { return }
        var missed: (any Error)?, state = self.runs
        switch first { case .success(let found): self.older = found; case .failure(let error): missed = error }
        switch second { case .success(let found): state = found; case .failure(let error): missed = error; case nil: break }
        show(state)
        // 断线那一句顶上已经在说。
        let problem = desk?.trouble == nil ? missed.map { "审查记录没读全：\($0.said)" } : nil
        if self.problem != problem { self.problem = problem }
    }

    private func show(_ found: ReviewRuns?) {
        if runs != found { runs = found }
        let now = ReviewRound.shown(older: older, runs: runs)
        if rounds != now { rounds = now }
    }

    // MARK: 派一场

    struct Draft: Equatable {
        var order: ReviewOrder
        /// 空的 = 一位审查者都没有。
        var reviewers: [Reviewer]
        /// 上回选的那位已经不在了，换成了谁。
        var swapped: String?
    }

    /// 打开那张表单先填什么：状态和审查者都现读，照着旧的填会把别处刚改的预约盖掉。
    func draft() async throws -> Draft {
        async let state: Void = reload()
        async let reviewers = api.reviewers()
        let (_, found) = try await (state, reviewers)
        version = runs?.version
        var draft = Draft(order: ReviewOrder(runs, reviewers: found), reviewers: found)
        guard let kept, kept.reservation == runs?.reservation else { return draft }
        // 上回没派成的：审查者没了只换审查者，别的都还是填的那些。
        let stand = draft.order.reviewerId
        draft.order = kept.order
        if !found.contains(where: { $0.id == kept.order.reviewerId }) {
            draft.order.reviewerId = stand
            draft.swapped = found.first { $0.id == stand }?.name
        }
        return draft
    }

    private func reload() async throws {
        let turn = reads.begin()
        let found = try await api.reviewRuns(id)
        if reads.land(turn) { show(found) }
    }

    /// 照这一刻的入口派出去，或者约上。
    func send(_ order: ReviewOrder) async {
        guard let entry, entry.enabled else { return }
        if entry.reserves { await perform(.reserve, order) { try api.reserveReview(id, order, over: version) } }
        else { await perform(.dispatch, order) { try api.dispatchReview(id, order) } }
    }

    func cancelReservation() async { await perform(.cancel) { try api.cancelReviewReservation(id, over: runs?.version) } }

    /// 让它照没通过的那份报告接着改。
    func repair() async { await perform(.repair) { try api.repairReview(id) } }

    private func perform(_ act: Act, _ order: ReviewOrder? = nil, _ once: () throws -> API.Once) async {
        guard sending == nil, let once = try? once() else { return }
        said = nil
        sending = Sending(act: act, order: order, once: once, asked: clock())
        await ask()
        // 多半只是断了一下，当场再问一次。
        await recheck()
    }

    /// 没等到回音的那一件：拿同一个号再问。电脑办过的把当时的答复再说一遍，没收到过的这才办，所以问几遍都只办一次；
    /// 问到答复才放开。
    func recheck() async {
        guard let mine = sending, mine.checking, !asking else { return }
        guard clock().timeIntervalSince(mine.asked) > 600 else { return await ask() }
        // 离开了很久才回来：当时那一条早就不会再到，人的主意可能也变了，不替他补办。
        guard (try? await reload()) != nil, sending == mine else { return }
        await resync()
        await load()
        finish(Notice("说不准办成没有", "当时没等到电脑回音。照现在显示的为准，没办成就再点一次。"))
    }

    private func ask() async {
        guard let mine = sending, !asking else { return }
        asking = true
        sending?.asked = clock()
        defer { asking = false }
        do {
            let found = try await api.review(mine.once)
            reads.wrote()
            show(found)
            if mine.act == .dispatch || mine.act == .repair { desk?.ran() }
            if mine.act == .repair { await untilLive() } else { await resync() }
            // 再问来的答复是当时那一刻的样子，断着的那会儿写下的「没读全」也还在。
            if mine.checking { await load() }
            finish()
        } catch let error where error.isSettled {
            // 多半是电脑上已经变了样：把新的拿来，再让人点。
            await resync()
            await load()
            version = runs?.version
            finish(error.isInterrupted ? Notice("说不准办成没有", "电脑办到一半重启了。照现在显示的为准，没办成就再点一次。") : Notice(mine.act.missed, error.said))
        } catch {
            if !mine.checking { sending?.checking = true }
        }
    }

    /// 修复那句话投出去要一小会儿，任务才显示在跑：等它动起来，不让人对着旧样子再点一次。
    private func untilLive() async {
        for _ in 0..<6 {
            await resync()
            if desk?.task(id)?.isLive == true { return }
            try? await Task.sleep(for: .milliseconds(500))
        }
    }

    /// `why` = 没办成的原因。
    private func finish(_ why: Notice? = nil) {
        guard let done = sending else { return }
        sending = nil
        if let why {
            kept = done.order.map { ($0, runs?.reservation) }
            said = why
        } else if done.order != nil {
            kept = nil
            landed += 1
        }
    }
}

private extension Error {
    /// 电脑（或 Hub）收到了、给了定论。别的都说不准办成没有。
    var isSettled: Bool { self is HubMachineError || (self as? APIError)?.settled == true }
    var isInterrupted: Bool { (self as? APIError)?.interrupted == true }
}

private func attempt<T: Sendable>(_ work: @Sendable () async throws -> T) async -> Result<T, any Error> {
    do { return .success(try await work()) } catch { return .failure(error) }
}
