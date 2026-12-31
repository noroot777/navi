import SwiftUI

/// 连着哪一台、换掉或断开。电脑上那些设置不在这里改。
struct SettingsView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.scenePhase) private var phase
    @Environment(\.openURL) private var openURL
    @State private var confirming = false

    static let privacy = URL(string: "https://github.com/noroot777/navi/blob/main/ios/PRIVACY.md")!
    private var version: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "" }

    var body: some View {
        List {
            Section {
                if let account = app.connection?.account { LabeledContent(account.viaHub ? "Hub" : "电脑", value: account.url.hostLabel) }
                NavigationLink("更换连接", value: Route.connect)
                Button("断开连接", role: .destructive) { confirming = true }.foregroundStyle(Theme.danger)
            }
            .listRowBackground(Theme.panel)
            if app.connection?.account.viaHub == true { notifications }
            Section {
                Link(destination: Self.privacy) {
                    HStack {
                        Text("隐私说明")
                        Spacer()
                        Image(systemName: "arrow.up.right").font(.footnote).foregroundStyle(Theme.faint)
                    }
                }
                LabeledContent("版本", value: version)
            }
            .listRowBackground(Theme.panel)
        }
        .paper()
        .navigationTitle("设置")
        .navigationBarTitleDisplayMode(.inline)
        .alert("断开连接？", isPresented: $confirming) {
            Button("断开", role: .destructive) { app.disconnect() }
            Button("取消", role: .cancel) {}
        } message: { Text("这台手机上存的地址和凭证会删掉，电脑上的任务不受影响。") }
    }

    private var notifications: some View {
        let notifier = app.notifier
        return Section {
            Toggle("通知", isOn: Binding { notifier.isOn || notifier.opening } set: { notifier.turn($0) }).tint(Theme.ok).disabled(!notifier.canTurn)
        } footer: {
            if notifier.hint != nil || notifier.isWaiting {
                VStack(alignment: .leading, spacing: 4) {
                    if let hint = notifier.hint { Text(hint) }
                    HStack(spacing: 20) {
                        if notifier.needsSystemSettings {
                            Button("去系统设置打开") {
                                // 去打开就是要：回来时准了，直接接着登记。
                                notifier.turn(true)
                                if let url = URL(string: UIApplication.openNotificationSettingsURLString) { openURL(url) }
                            }
                            .frame(minHeight: 44)
                        }
                        if notifier.isWaiting { Button("不再等待") { notifier.turn(false) }.frame(minHeight: 44) }
                    }
                    .font(.footnote.weight(.medium))
                }
            }
        }
        .listRowBackground(Theme.panel)
        .task(id: phase) { if phase == .active { await notifier.check().value } }
    }
}
