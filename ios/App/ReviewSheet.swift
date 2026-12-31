import SwiftUI

/// 派一场审查。任务后面还会再动的话派的是「跑完再审」，约过了再打开就是改它。
struct ReviewSheet: View {
    var board: ReviewBoard
    @Environment(\.dismiss) private var dismiss
    @State private var order: ReviewOrder?
    @State private var reviewers: [Reviewer] = []
    @State private var loading = true
    @State private var problem: String?

    /// 正发着的照发的那一件算：派出去之后任务就动了，入口跟着变，表单上写的不该变。
    private var reserves: Bool { board.sending.map { $0.act == .reserve } ?? (board.entry?.reserves == true) }

    var body: some View {
        NavigationStack {
            Group {
                if let order = Binding($order) { form(order) }
                else if loading { ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity) }
                else {
                    LinkWait(text: problem ?? "还没有审查者。\n先在电脑上打开「设置 → 审查者」建一位。") {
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
        .onChange(of: board.said) { if let said = board.said { Task { await refused(said.message) } } }
    }

    private func form(_ order: Binding<ReviewOrder>) -> some View {
        Form {
            Section {
                Picker("审查者", selection: order.reviewerId) { ForEach(reviewers) { Text($0.name).tag($0.id) } }.tint(Theme.muted)
                if let runner = order.wrappedValue.runner { LabeledContent("这一次用", value: runner.label) }
                Picker("检查类型", selection: order.check) { ForEach(ReviewOrder.Check.allCases, id: \.self) { Text($0.label) } }.tint(Theme.muted)
                Stepper(value: order.retryLimit, in: 0...ReviewOrder.maxRetries) {
                    Text(order.wrappedValue.retryLimit == 0 ? "没通过就停下" : "没通过自动复审 \(order.wrappedValue.retryLimit) 轮").monospacedDigit()
                }
            }
            Section { TextField("附言：想让它重点看什么", text: order.note, axis: .vertical).lineLimit(3...8) }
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
                Button(button) { send(order.wrappedValue) }.buttonStyle(.primary).disabled(board.sending != nil || board.entry?.enabled != true)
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
            reviewers = found?.reviewers ?? []
            order = found?.order
        } catch { problem = "没读到审查者：\(error.said)" }
        loading = false
    }

    private func send(_ order: ReviewOrder) {
        problem = nil
        Task { await board.send(order) }
    }

    /// 没办成：填的都留着。选的那位可能刚在电脑上删了，换一位并说清楚。
    private func refused(_ why: String) async {
        problem = why
        guard let found = try? await board.desk.api.reviewers(), let picked = order?.reviewerId else { return }
        reviewers = found
        guard !found.contains(where: { $0.id == picked }) else { return }
        if let first = found.first {
            order?.reviewerId = first.id
            problem = "\(why)，已换成「\(first.name)」"
        } else {
            problem = nil
            order = nil
        }
    }
}
