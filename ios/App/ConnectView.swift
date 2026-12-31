import SwiftUI
import VisionKit

/// 连上一台 Navi：自己电脑上的（局域网、Tailscale），或者自己部署的 Hub。填的是哪一种由那个地址自己答，不让人选。
/// 每一步怎么判在 Core/Connecting.swift，这里只画走到哪一步。
struct ConnectView: View {
    @Environment(AppModel.self) private var model
    @State private var input = ""
    @State private var step: Connecting.Step?
    @State private var problem: String?
    @State private var work: Task<Void, Never>?
    @State private var scanning = false

    private let connecting = Connecting()
    private static let install = URL(string: "https://github.com/noroot777/navi#readme")!

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                switch step {
                case .key(let url, let ask):
                    KeyStep(url: url, ask: ask, busy: work != nil, back: back) { key in go { try await connecting.submit(key: key, to: url, ask: ask) } }
                case .pair(let url, let ticket):
                    PairStep(url: url, ticket: ticket, back: back) { step = .key(url: url, ask: .access) }
                        .task(id: ticket) { await wait(url, ticket) }
                default: address
                }
                if let problem { Problem(text: problem) }
            }
            .padding(24)
            .padding(.top, model.connection == nil ? 48 : 0)
        }
        .scrollBounceBehavior(.basedOnSize)
        .scrollDismissesKeyboard(.interactively)
        .background(Theme.background)
        .safeAreaInset(edge: .bottom) {
            if step == nil && model.connection == nil {
                Link("电脑上还没装 Navi", destination: Self.install).font(.subheadline.weight(.medium)).padding(.vertical, 12)
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { if input.isEmpty { input = model.connection?.account.url ?? "" } }
        .onDisappear { work?.cancel() }
        .fullScreenCover(isPresented: $scanning) {
            ScannerView { text in
                scanning = false
                if text.lowercased().hasPrefix("http"), Address(text) != nil { knock(text) } else { problem = "这不是 Navi 的二维码" }
            }
        }
    }

    @ViewBuilder private var address: some View {
        Text("连接到 Navi").font(.title.weight(.semibold)).accessibilityAddTraits(.isHeader)
        TextField("电脑地址或 Hub 网址", text: $input)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .keyboardType(.URL)
            .submitLabel(.go)
            .onSubmit { knock(input) }
            .onChange(of: input) { problem = nil }
            .disabled(work != nil)
            .field()
        Button(work == nil ? "连接" : "连接中…") { knock(input) }
            .buttonStyle(.primary)
            .disabled(work != nil || input.trimmed.isEmpty)
        if DataScannerViewController.isSupported {
            Button("扫码连接") { scanning = true }.buttonStyle(.secondary).disabled(work != nil)
        }
    }

    private func knock(_ text: String) {
        guard let address = Address(text) else { problem = "这不像一个地址。填电脑的 Tailscale 或局域网地址，或者 Hub 的网址"; return }
        let saved = model.connection?.account
        go { try await connecting.knock(address, saved: saved) }
    }

    private func go(_ next: @escaping () async throws -> Connecting.Step) {
        work?.cancel()
        problem = nil
        work = Task {
            do {
                let found = try await next()
                guard !Task.isCancelled else { return }
                advance(found)
            } catch {
                guard !Task.isCancelled else { return }
                problem = error is Said || error is APIError ? error.said : "没连上：\(error.said)"
            }
            work = nil
        }
    }

    private func advance(_ next: Connecting.Step) {
        if case .connected(let account) = next { model.connect(account) } else { step = next }
    }

    private func back() {
        work?.cancel()
        work = nil
        problem = nil
        step = nil
    }

    /// 等电脑那边点头。
    private func wait(_ url: String, _ ticket: PairTicket) async {
        while true {
            do { try await Task.sleep(for: .seconds(2)) } catch { return }
            let claim = await connecting.claim(url, ticket)
            guard !Task.isCancelled else { return }
            switch claim {
            case .pending: continue
            case .approved(let token): model.connect(Account(url: url, credential: token, viaHub: false))
            case .denied: back(); problem = "电脑上拒绝了这次申请"
            case .gone: back(); problem = "等太久，这次申请过期了，再连一次"
            }
            return
        }
    }
}

private struct StepHead: View {
    var title: String
    var url: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).font(.title2.weight(.semibold)).accessibilityAddTraits(.isHeader)
            Text(url.hostLabel).font(.subheadline).foregroundStyle(Theme.muted).lineLimit(1)
            if url.sendsInClear {
                Text("这个地址在公网上又没有加密，凭证和任务内容会明文传过去。换成 Tailscale 地址或 https 更稳妥。")
                    .font(.footnote).foregroundStyle(Theme.warn)
            }
        }
    }
}

private struct KeyStep: View {
    var url: String
    var ask: Connecting.Ask
    var busy: Bool
    var back: () -> Void
    var submit: (String) -> Void
    @State private var key = ""
    @FocusState private var typing: Bool

    private var words: (title: String, place: String) {
        switch ask {
        case .hub: ("填你在 Hub 上的 key", "用浏览器登录 Hub，在「设置 → 我的账号 → 我的 key」里拿。")
        case .user: ("填你的 key", "在电脑上打开 Navi，在「设置 → 我的 key」里拿。")
        case .access: ("填访问密钥", "在电脑上打开 Navi，在「设置 → 默认规则 → 远程访问」里拿。")
        }
    }
    private var ready: Bool { !key.trimmed.isEmpty && !busy }

    var body: some View {
        StepHead(title: words.title, url: url)
        SecureField("navi_…", text: $key)
            .focused($typing)
            .submitLabel(.go)
            .onSubmit { if ready { submit(key.trimmed) } }
            .accessibilityLabel(words.title)
            .field()
            .onAppear { typing = true }
        Text(words.place).font(.footnote).foregroundStyle(Theme.muted)
        Button(busy ? "连接中…" : "连接") { submit(key.trimmed) }.buttonStyle(.primary).disabled(!ready)
        Button("返回", action: back).font(.subheadline.weight(.medium)).frame(maxWidth: .infinity, minHeight: 44)
    }
}

private struct PairStep: View {
    var url: String
    var ticket: PairTicket
    var back: () -> Void
    var useKey: () -> Void

    var body: some View {
        StepHead(title: "在电脑上点「允许」", url: url)
        VStack(spacing: 24) {
            Text(ticket.code)
                .font(.system(size: 56, weight: .semibold)).monospacedDigit().tracking(12).padding(.leading, 12)
                .accessibilityLabel("配对码 \(ticket.code)")
            HStack(spacing: 8) {
                ProgressView()
                Text("电脑上会显示同样的数字").font(.subheadline).foregroundStyle(Theme.muted)
            }
            VStack(spacing: 0) {
                Button("改用访问密钥", action: useKey).frame(minHeight: 44)
                Button("返回", action: back).frame(minHeight: 44)
            }
            .font(.subheadline.weight(.medium))
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 10)
    }
}
