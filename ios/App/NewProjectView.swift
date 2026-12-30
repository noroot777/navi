import SwiftUI

struct NewProjectView: View {
    var desk: Desk
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var path = ""
    /// 多人模式下普通成员只能放在自己的目录里；nil = 随便放。
    @State private var home: String?
    /// nil = 目录名跟着项目名走。
    @State private var tail: String?
    @State private var busy = false
    @State private var problem: String?
    @FocusState private var naming: Bool

    private var folder: String { tail ?? ProjectPath.directory(for: name) }
    private var full: String? { ProjectPath.full(home: home, tail: folder, free: path) }

    var body: some View {
        NavigationStack {
            Form {
                Section { TextField("项目名", text: $name).focused($naming) }
                Section {
                    if home != nil {
                        TextField("目录名", text: Binding { folder } set: { tail = String($0.drop { "/\\".contains($0) }) }).textInputAutocapitalization(.never).autocorrectionDisabled()
                    } else {
                        TextField("仓库在电脑上的路径", text: $path).textInputAutocapitalization(.never).autocorrectionDisabled()
                    }
                } footer: { Text(home == nil ? "可以先空着，以后到电脑上补。" : full.map { "建在 \($0)" } ?? "可以先空着，以后到电脑上补。") }
                if let problem { Problem(text: problem) }
            }
            .listRowBackground(Theme.panel)
            .disabled(busy)
            .paper()
            .navigationTitle("新建项目")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() }.disabled(busy) } }
            .safeAreaInset(edge: .bottom) {
                Button(busy ? "创建中…" : "创建", action: create).buttonStyle(.primary).disabled(busy || name.trimmed.isEmpty).padding(.horizontal, 16).padding(.vertical, 10)
            }
        }
        .interactiveDismissDisabled(busy)
        .onAppear { naming = true }
        // 问不出身份就给自由输入：不该放的地方服务端会拦。
        .task { if let me = try? await desk.api.me(), me.isMulti, me.user?.role != "admin" { home = me.homeDir } }
    }

    private func create() {
        let named = name.trimmed, place = full
        busy = true
        problem = nil
        Task {
            do {
                let project = try await desk.api.createProject(name: named, repoPath: place)
                desk.put(project)
                desk.projectId = project.id
                dismiss()
            } catch { problem = error.said }
            busy = false
        }
    }
}
