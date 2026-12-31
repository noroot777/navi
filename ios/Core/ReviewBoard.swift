import Foundation
import Observation

/// 一条任务的审查：历轮的结论，和能对它做的那几件事（派、约、取消预约、按意见修复）。
@MainActor @Observable
final class ReviewBoard {
    let id: String
    let desk: Desk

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
    /// 没办成的那一件和原因。表单开着就写在表单上，不然弹出来说。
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
        /// 发的时候已经有的那几场。
        var known: Set<String>
        /// 没等到回音，要重读一遍才知道办成没有。
        var checking = false

        /// 照刚读到的看，它办成了没有。
        func landed(in now: ReviewRuns, live: Bool) -> Bool {
            let more = now.reviews.contains { $0.mergeCommit == nil && !known.contains($0.id) }
            return switch act {
            case .dispatch: more
            case .reserve: more || order?.matches(now.reservation) == true
            case .cancel: !now.reservation.armed
            case .repair: live
            }
        }
    }

    @ObservationIgnored private var reads = Reads()
    /// 审查记在两处，各留各的最近一份：一处没读成，不带走另一处的。
    @ObservationIgnored private var older: OlderReviews?
    /// 没派成的那一份，和当时约着的；再打开接着填。
    @ObservationIgnored private var kept: (order: ReviewOrder, reservation: ReviewRuns.Reservation?)?
    /// 重读任务自己那一份；回 false 是没读到。
    @ObservationIgnored private let resync: @MainActor @Sendable () async -> Bool

    init(id: String, desk: Desk, resync: @escaping @MainActor @Sendable () async -> Bool) {
        self.id = id
        self.desk = desk
        self.resync = resync
    }

    private var api: API { desk.api }
    private var isFree: Bool { desk.task(id)?.workflowMode == "free" }
    var isRunning: Bool { rounds.contains { $0.verdict == .running } }
    var entry: ReviewEntry? { desk.task(id).flatMap { ReviewEntry($0, hold: hold, runs: runs) } }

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
        let problem = desk.trouble == nil ? missed.map { "审查记录没读全：\($0.said)" } : nil
        if self.problem != problem { self.problem = problem }
    }

    private func show(_ found: ReviewRuns?) {
        if runs != found { runs = found }
        let now = ReviewRound.shown(older: older, runs: runs)
        if rounds != now { rounds = now }
    }

    // MARK: 派一场

    /// 打开那张表单先填什么：状态和审查者都现读，照着旧的填会把别处刚改的预约盖掉。回 nil 是一位审查者都没有。
    func draft() async throws -> (order: ReviewOrder, reviewers: [Reviewer])? {
        async let state: Void = reload()
        async let reviewers = api.reviewers()
        let (_, found) = try await (state, reviewers)
        guard var order = ReviewOrder(runs, reviewers: found) else { return nil }
        if let kept, kept.reservation == runs?.reservation, found.contains(where: { $0.id == kept.order.reviewerId }) { order = kept.order }
        return (order, found)
    }

    private func reload() async throws {
        let turn = reads.begin()
        let found = try await api.reviewRuns(id)
        if reads.land(turn) { show(found) }
    }

    /// 照这一刻的入口派出去，或者约上。
    func send(_ order: ReviewOrder) async {
        guard let entry, entry.enabled else { return }
        await perform(entry.reserves ? .reserve : .dispatch, order) { [api, id] in
            try await entry.reserves ? api.reserveReview(id, order) : api.dispatchReview(id, order)
        }
    }

    func cancelReservation() async { await perform(.cancel) { [api, id] in try await api.cancelReviewReservation(id) } }

    /// 让它照没通过的那份报告接着改。
    func repair() async { await perform(.repair) { [api, id] in try await api.repairReview(id) } }

    private func perform(_ act: Act, _ order: ReviewOrder? = nil, _ work: () async throws -> ReviewRuns) async {
        guard sending == nil else { return }
        said = nil
        sending = Sending(act: act, order: order, known: Set((runs?.reviews ?? []).map(\.id)))
        do {
            let found = try await work()
            reads.wrote()
            show(found)
            if act == .repair { await untilLive() } else { _ = await resync() }
            finish()
        } catch let error where error.isRefusal {
            // 多半是电脑上已经变了样：把新的拿来，再让人点。
            _ = await resync()
            await load()
            finish(error.said)
        } catch {
            sending?.checking = true
            await recheck()
        }
    }

    /// 修复那句话投出去要一小会儿，任务才显示在跑：等它动起来，不让人对着旧样子再点一次。
    private func untilLive() async {
        for _ in 0..<6 {
            _ = await resync()
            if desk.task(id)?.isLive == true { return }
            try? await Task.sleep(for: .milliseconds(500))
        }
    }

    /// `why` = 没办成的原因。
    private func finish(_ why: String? = nil) {
        guard let done = sending else { return }
        sending = nil
        if let why {
            kept = done.order.map { ($0, runs?.reservation) }
            said = Notice(done.act.missed, why)
        } else if done.order != nil {
            kept = nil
            landed += 1
        }
    }

    /// 没等到回音的那一件：照电脑上的重读一遍，读到了才放开。没读到就等下一拍再来。
    func recheck() async {
        guard let mine = sending, mine.checking, await resync() else { return }
        if mine.act == .repair { await untilLive() }
        let turn = reads.begin()
        do {
            let found = try await api.reviewRuns(id)
            guard sending == mine else { return }
            if reads.land(turn) { show(found) }
            finish(mine.landed(in: found, live: desk.task(id)?.isLive == true) ? nil : "没等到电脑回音。照电脑上的看还没办成，可以再点一次。")
            // 断着的那会儿写下的「没读全」跟着重读，不留到下一拍。
            if problem != nil { await load() }
        } catch {
            if error.isRefusal, sending == mine { finish(error.said) }
        }
    }
}

private extension Error {
    /// 电脑（或 Hub）收到了、明说不办。别的都说不准办成没有。
    var isRefusal: Bool { self is HubMachineError || (self as? APIError).map { (400..<500).contains($0.status) } == true }
}

private func attempt<T: Sendable>(_ work: @Sendable () async throws -> T) async -> Result<T, any Error> {
    do { return .success(try await work()) } catch { return .failure(error) }
}
