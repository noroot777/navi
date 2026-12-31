import SwiftUI

/// 停在这儿说原因，底下给出路。
struct LinkWait<Actions: View>: View {
    var text: String
    @ViewBuilder var actions: Actions

    var body: some View {
        VStack(spacing: 20) {
            Text(text).font(.subheadline).foregroundStyle(Theme.muted).multilineTextAlignment(.center)
            VStack(spacing: 4) { actions }
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// 这个连接还一轮都没拉成。照样每 5 秒再试一次，通了自己变成列表。
struct FirstPullWait: View {
    @Environment(AppModel.self) private var model
    var connection: Connection
    var desk: Desk
    var switchMachine: () -> Void
    @State private var trying = false

    var body: some View {
        switch desk.trouble {
        case .offline(let body):
            LinkWait(text: body.text(name: connection.spokenName)) {
                if connection.machines?.contains(where: { $0.online && $0.id != desk.machine?.id }) == true { Button("换一台电脑", action: switchMachine).buttonStyle(.primary) }
            }
        case .revoked:
            LinkWait(text: LinkBanner.revoked) { reconnect("重新连接").buttonStyle(.primary) }
        case .down(let text):
            LinkWait(text: text) {
                Button(trying ? "重试中…" : "重试") {
                    trying = true
                    Task { await connection.refresh(); trying = false }
                }
                .buttonStyle(.primary).disabled(trying)
                reconnect("换个地址").font(.subheadline.weight(.medium)).frame(minHeight: 44)
            }
        case nil: EmptyView()
        }
    }

    private func reconnect(_ label: String) -> some View { Button(label) { model.path.append(.connect) } }
}

/// 断了以后顶上那一句，列表和任务页共用。连回来自己消失，不弹窗。
struct LinkBanner: View {
    @Environment(AppModel.self) private var model
    var connection: Connection
    var desk: Desk
    var switchMachine: () -> Void

    static let revoked = "这台手机的凭证不能用了，可能已在电脑上被移除"

    var body: some View {
        switch desk.trouble {
        case .offline(let body):
            let others = (connection.machines ?? []).filter { $0.online && $0.id != desk.machine?.id }
            banner(body.text(name: connection.spokenName)) {
                if others.count == 1, let only = others.first {
                    Button("切到「\(only.ref.label(among: connection.machines ?? []))」") { connection.use(only.ref) }
                } else if !others.isEmpty { Button("换一台电脑", action: switchMachine) }
            }
        case .revoked: banner(Self.revoked) { Button("重新连接") { model.path.append(.connect) } }
        case .down(let text): banner(text) {}
        case nil: EmptyView()
        }
    }

    private func banner(_ text: String, @ViewBuilder action: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(text)
            action().fontWeight(.semibold).buttonStyle(.borderless)
        }
        .font(.footnote)
        .foregroundStyle(Theme.ink)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 16).padding(.vertical, 10)
        .background(Theme.raised)
    }
}

/// 名下的电脑，一行一台。不在线的也能选：先看着它，连回来自己就好了。
private struct MachineRows: View {
    var connection: Connection
    var picked: () -> Void = {}

    var body: some View {
        ForEach(connection.machines ?? []) { machine in
            let current = machine.id == connection.desk?.machine?.id
            let label = machine.ref.label(among: connection.machines ?? [])
            Button { connection.use(machine.ref); picked() } label: {
                HStack(spacing: 12) {
                    Circle().fill(machine.online ? Theme.ok : Theme.faint).frame(width: 8, height: 8)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(label).font(.callout.weight(.medium)).foregroundStyle(Theme.ink)
                        if !machine.online { Text(machine.seenText).font(.caption).foregroundStyle(Theme.faint) }
                    }
                    Spacer()
                    if current { Image(systemName: "checkmark").foregroundStyle(Theme.ink) }
                }
                .frame(minHeight: 48)
                .contentShape(.rect)
            }
            .accessibilityLabel("\(label)，\(machine.seenText)")
            .accessibilityAddTraits(current ? .isSelected : [])
            .listRowBackground(Theme.panel)
        }
    }
}

/// 还不知道看哪一台：头一次连上有好几台要选，或者刚才那台被解绑了。
struct MachineGate: View {
    var connection: Connection

    private var why: String? {
        let parts = [connection.choosing?.gone.map { "「\($0)」已经从你的账号解绑。" }, connection.machines?.isEmpty == true ? HubOffline.howToBind : nil]
        let said = parts.compactMap { $0 }.joined()
        return said.isEmpty ? nil : said
    }

    var body: some View {
        List {
            Section { MachineRows(connection: connection) } header: {
                if let why { Text(why).font(.subheadline).foregroundStyle(Theme.muted).textCase(nil).padding(.bottom, 8) }
            }
        }
        .paper()
        .navigationTitle(connection.machines?.isEmpty == true ? "还没有电脑" : "选一台电脑")
    }
}

struct MachineSheet: View {
    var connection: Connection
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List { MachineRows(connection: connection) { dismiss() } }
                .paper()
                .navigationTitle("换一台电脑")
                .navigationBarTitleDisplayMode(.inline)
        }
        .presentationDetents([.medium, .large])
    }
}
