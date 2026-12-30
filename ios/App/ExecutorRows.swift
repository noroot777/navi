import SwiftUI

/// 新建任务时「交给谁」那几行背后的东西：那台电脑上有哪些执行器、各能跑什么模型。
@MainActor @Observable
final class ExecutorChoice {
    let desk: Desk
    var pick = ExecutorPick(agentType: "claude")
    private(set) var roster: ExecutorRoster?
    private(set) var catalog: ModelCatalog?
    private(set) var provided: [String]?
    private(set) var problem: String?

    init(desk: Desk) { self.desk = desk }

    func load() async {
        let api = desk.api
        async let profiles = try? api.executors()
        async let providers = try? api.providers()
        async let detected = try? api.detectAgents()
        let found = ExecutorRoster(profiles: await profiles ?? [], providers: await providers ?? [], detected: await detected)
        roster = found
        pick = found.usable(pick)
        await loadModels()
    }

    var provider: Provider? { roster?.provider(pick) }
    private var profile: ExecutorProfile? { roster?.profile(pick) }
    private static func said(_ text: String?) -> String? { text?.trimmed.isEmpty == false ? text : nil }

    /// 不指定时会用哪个模型。
    var inheritedModel: String? { Self.said(profile?.model) ?? Self.said(provider?.model) }
    var inheritedEffort: String? { Self.said(profile?.reasoningEffort) }
    var model: String? { Self.said(pick.model) ?? inheritedModel }
    var effort: String? { Self.said(pick.effort) ?? inheritedEffort }
    var name: String { roster?.label(pick) ?? "默认 \(pick.agentType)" }

    /// 挂了供应商的跑的是供应商的模型，CLI 自己报的那份清单和档位说的是另一回事。
    var models: [String] {
        let known = provider != nil ? provided ?? [] : catalog?.type == pick.agentType ? catalog!.models : CliPresets.models[pick.agentType] ?? []
        guard let mine = Self.said(pick.model), !known.contains(mine) else { return known }
        return [mine] + known
    }
    var efforts: [String] {
        Effort.levels(pick.agentType, model: model, probed: provider == nil && catalog?.type == pick.agentType ? catalog?.modelEfforts : nil)
    }
    /// 选着的水平这个模型吃不下。换模型不悄悄改水平，写清楚让人自己定。
    var effortClash: String? {
        guard let effort, !efforts.contains(effort) else { return nil }
        return "\(model ?? "当前模型") 不支持\(pick.effort == nil ? "执行器默认的 " : " ")\(Effort.label(effort))，换个智能水平或模型"
    }

    func loadModels() async {
        problem = nil
        if let provider {
            provided = desk.providerModels[provider.id]
            guard provided == nil else { return }
            do {
                let found = try await desk.api.providerModels(provider)
                desk.providerModels[provider.id] = found
                if self.provider?.id == provider.id { provided = found }
            } catch { if self.provider?.id == provider.id, !Task.isCancelled { problem = "没拉到「\(provider.name)」的模型：\(error.said)" } }
            return
        }
        let type = pick.agentType
        catalog = desk.models[type]
        // 问不到就用内置的那份，照常能选。
        guard catalog == nil, let found = try? await desk.api.cliModels(type).first(where: { $0.type == type }) else { return }
        desk.models[type] = found
        if pick.agentType == type { catalog = found }
    }
}

struct ExecutorRows: View {
    @Bindable var choice: ExecutorChoice

    var body: some View {
        NavigationLink(value: NewTaskView.Page.executor) { LabeledContent("智能体", value: choice.name) }
        NavigationLink(value: NewTaskView.Page.model) { LabeledContent("模型", value: choice.model ?? "跟随执行器") }
        if !choice.efforts.isEmpty || choice.effort != nil {
            Picker("智能水平", selection: $choice.pick.effort) {
                Text(choice.inheritedEffort.map { "跟随执行器（\(Effort.label($0))）" } ?? "跟随执行器").tag(String?.none)
                ForEach(levels, id: \.self) { Text(Effort.label($0)).tag(String?.some($0)) }
            }
            .tint(Theme.muted)
        }
        if let clash = choice.effortClash { Problem(text: clash) }
    }

    private var levels: [String] {
        guard let mine = choice.pick.effort, !choice.efforts.contains(mine) else { return choice.efforts }
        return choice.efforts + [mine]
    }
}

/// 一行可选的：名字、一句说明、选中打勾。
struct ChoiceRow: View {
    var title: String
    var detail: String?
    var picked: Bool
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).foregroundStyle(Theme.ink)
                    if let detail { Text(detail).font(.caption).foregroundStyle(Theme.muted) }
                }
                Spacer()
                if picked { Image(systemName: "checkmark").fontWeight(.semibold).foregroundStyle(Theme.ink) }
            }
            .contentShape(.rect)
        }
        .accessibilityAddTraits(picked ? .isSelected : [])
        .listRowBackground(Theme.panel)
    }
}

struct ExecutorPage: View {
    var choice: ExecutorChoice
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        List(choice.roster?.options(for: choice.pick) ?? []) { option in
            ChoiceRow(title: option.label, detail: option.detail, picked: option.executorId == choice.pick.executorId && option.type == choice.pick.agentType) {
                choice.pick = choice.pick.switching(to: option.type, option.executorId)
                Task { await choice.loadModels() }
                dismiss()
            }
        }
        .paper()
        .overlay { if choice.roster == nil { ProgressView() } }
        .navigationTitle("智能体")
        .navigationBarTitleDisplayMode(.inline)
    }
}

struct ModelPage: View {
    var choice: ExecutorChoice
    @Environment(\.dismiss) private var dismiss
    @State private var typed = ""

    var body: some View {
        List {
            Section {
                HStack {
                    TextField("模型全名", text: $typed).textInputAutocapitalization(.never).autocorrectionDisabled().submitLabel(.done).onSubmit(useTyped)
                    if !typed.trimmed.isEmpty { Button("使用", action: useTyped).fontWeight(.semibold).buttonStyle(.borderless) }
                }
                .listRowBackground(Theme.panel)
            }
            Section {
                ChoiceRow(title: "跟随执行器", detail: choice.inheritedModel, picked: choice.pick.model == nil) { use(nil) }
                ForEach(shown, id: \.self) { model in ChoiceRow(title: model, picked: choice.pick.model == model) { use(model) } }
                if choice.provider != nil, choice.provided == nil, choice.problem == nil { ProgressView().frame(maxWidth: .infinity).listRowBackground(Theme.panel) }
                if let problem = choice.problem {
                    Problem(text: problem).listRowBackground(Theme.panel)
                    Button("再试一次") { Task { await choice.loadModels() } }.listRowBackground(Theme.panel)
                }
            }
        }
        .paper()
        .navigationTitle("模型")
        .navigationBarTitleDisplayMode(.inline)
    }

    /// 边打边筛：供应商那边常有几百个。
    private var shown: [String] {
        let want = typed.trimmed
        return want.isEmpty ? choice.models : choice.models.filter { $0.localizedCaseInsensitiveContains(want) }
    }

    private func useTyped() { if !typed.trimmed.isEmpty { use(typed.trimmed) } }
    private func use(_ model: String?) {
        choice.pick.model = model
        dismiss()
    }
}
