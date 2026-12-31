import SwiftUI

/// 派一场审查。任务后面还会再动的话派的是「跑完再审」，约过了再打开就是改它。
struct ReviewSheet: View {
    var board: ReviewBoard
    @Environment(\.dismiss) private var dismiss
    /// 填着的那一份从头到尾都在：审查者没了只换掉该换的，别的不动。
    @State private var order = ReviewOrder()
    /// 空的 = 一位审查者都没有；还没读到是 nil。
    @State private var reviewers: [Reviewer]?
    @State private var loading = true
    @State private var problem: String?

    /// 正发着的照发的那一件算：派出去之后任务就动了，入口跟着变，表单上写的不该变。
    private var reserves: Bool { board.sending.map { $0.act == .reserve } ?? (board.entry?.reserves == true) }

    var body: some View {
        NavigationStack {
            Group {
                if let reviewers, !reviewers.isEmpty { form(reviewers) }
                else if loading { ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity) }
                else {
                    LinkWait(text: [problem, reviewers == nil ? nil : "还没有审查者。\n先在电脑上打开「设置 → 审查者」建一位。"].compactMap { $0 }.joined(separator: "\n\n")) {
                        Button("重新读取") { Task { await load() } }.buttonStyle(.primary)
                    }
                }
            }
            .background(Theme.background)
            .navigationTitle(!reserves ? "派审查" : board.entry?.armed == true ? "调整预约审查" : "预约审查")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } } }
        }
        .presentationDetents([.height(520), .large])
        .presentationBackground(Theme.background)
        .task { await load() }
        .onChange(of: board.landed) { dismiss() }
        .onChange(of: board.said) {
            guard let said = board.said else { return }
            board.said = nil
            Task { await refused(said.message) }
        }
    }

    private func form(_ reviewers: [Reviewer]) -> some View {
        Form {
            Section {
                Picker("审查者", selection: $order.reviewerId) { ForEach(reviewers) { Text($0.name).tag($0.id) } }.tint(Theme.muted)
                if let runner = order.runner { LabeledContent("这一次用", value: runner.label) }
                Picker("检查类型", selection: $order.check) { ForEach(ReviewOrder.Check.allCases, id: \.self) { Text($0.label) } }.tint(Theme.muted)
                Stepper(value: $order.retryLimit, in: 0...ReviewOrder.maxRetries) {
                    Text(order.retryLimit == 0 ? "没通过就停下" : "没通过自动复审 \(order.retryLimit) 轮").monospacedDigit()
                }
            }
            Section { TextField("附言：想让它重点看什么", text: $order.note, axis: .vertical).lineLimit(3...8) }
        }
        .listRowBackground(Theme.panel)
        .contentMargins(.top, 12, for: .scrollContent)
        .disabled(board.sending != nil)
        .paper()
        .scrollDismissesKeyboard(.interactively)
        .safeAreaInset(edge: .bottom) {
            VStack(alignment: .leading, spacing: 10) {
                if board.sending?.checking == true { Text("没等到电脑回音，正在核对办成没有").font(.subheadline).foregroundStyle(Theme.muted) }
                else if let problem { Problem(text: problem) }
                Button(button) { send() }.buttonStyle(.primary).disabled(board.sending != nil || board.entry?.enabled != true)
            }
            .padding(.horizontal, 16).padding(.vertical, 10).background(Theme.background)
        }
    }

    private var button: String {
        if let sending = board.sending { return sending.checking ? "核对中…" : reserves ? "保存中…" : "启动中…" }
        guard let entry = board.entry, entry.enabled else { return board.entry?.label ?? "派审查" }
        return entry.reserves ? entry.armed ? "保存预约" : "预约审查" : "开始审查"
    }

    private func load() async {
        loading = true
        problem = nil
        do {
            let found = try await board.draft()
            order = found.order
            reviewers = found.reviewers
            problem = found.swapped.map(Self.gone)
        } catch { problem = "没读到审查者：\(error.said)" }
        loading = false
    }

    private func send() {
        problem = nil
        Task { await board.send(order) }
    }

    private static func gone(_ name: String) -> String { "上次选的审查者已经不在了，换成了「\(name)」" }

    /// 没办成：填的都留着。选的那位可能刚在电脑上删了，换一位并说清楚。
    private func refused(_ why: String) async {
        problem = why
        guard let found = try? await board.draft() else { return }
        reviewers = found.reviewers
        guard !found.reviewers.contains(where: { $0.id == order.reviewerId }) else { return }
        order.reviewerId = found.order.reviewerId
        if let name = found.swapped { problem = "\(why)，已换成「\(name)」" }
    }
}
