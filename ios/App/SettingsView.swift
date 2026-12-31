import SwiftUI

/// 连着哪一台、换掉或断开。电脑上那些设置不在这里改。
struct SettingsView: View {
    @Environment(AppModel.self) private var app
    @State private var confirming = false
    @State private var leaving = false

    static let privacy = URL(string: "https://github.com/noroot777/navi/blob/main/ios/PRIVACY.md")!
    private var version: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "" }

    var body: some View {
        List {
            Section {
                if let account = app.connection?.account { LabeledContent(account.viaHub ? "Hub" : "电脑", value: account.url.hostLabel) }
                NavigationLink("更换连接", value: Route.connect)
                Button(leaving ? "正在断开…" : "断开连接", role: .destructive) { confirming = true }.foregroundStyle(Theme.danger).disabled(leaving)
            }
            .listRowBackground(Theme.panel)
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
            Button("断开", role: .destructive) { leaving = true; Task { await app.disconnect() } }
            Button("取消", role: .cancel) {}
        } message: { Text("这台手机上存的地址和凭证会删掉，电脑上的任务不受影响。") }
    }
}
