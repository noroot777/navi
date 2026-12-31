import Foundation

/// 交给谁、用哪个模型、多大力气。
struct ExecutorPick: Equatable, Sendable {
    var agentType: String
    /// nil = 这类 CLI 的默认执行器。
    var executorId: String?
    var model: String?
    var effort: String?

    /// 换执行器：原来那套模型名、智能水平在新的上面多半不存在，一起作废。
    func switching(to type: String, _ executor: String?) -> ExecutorPick {
        let same = executorId != nil || executor != nil ? executorId == executor : agentType == type
        return same ? ExecutorPick(agentType: type, executorId: executor, model: model, effort: effort) : ExecutorPick(agentType: type, executorId: executor)
    }
}

/// 那台电脑上有哪些执行器。
struct ExecutorRoster: Equatable, Sendable {
    var profiles: [ExecutorProfile]
    var providers: [Provider]
    /// 探到装着的 CLI，照目录的先后；nil = 没探成，分不清「没装」和「探不出来」。
    var installed: [String]?

    init(profiles: [ExecutorProfile], providers: [Provider], detected: [DetectedAgent]?) {
        self.profiles = profiles
        self.providers = providers
        installed = detected.map { found in CliPresets.agentTypes.filter { type in found.contains { $0.type == type && $0.available } } }
    }

    struct Option: Identifiable, Equatable, Sendable {
        var type: String
        var executorId: String?
        var label: String
        var detail: String
        var id: String { executorId ?? "default:\(type)" }
    }

    func profile(_ pick: ExecutorPick) -> ExecutorProfile? {
        profiles.first { $0.id == pick.executorId }
            ?? profiles.first { $0.type == pick.agentType && $0.isDefault }
            ?? profiles.first { $0.type == pick.agentType }
    }

    func provider(_ pick: ExecutorPick) -> Provider? {
        profile(pick)?.providerId.flatMap { id in providers.first { $0.id == id } }
    }

    func label(_ pick: ExecutorPick) -> String { profiles.first { $0.id == pick.executorId }?.name ?? "默认 \(pick.agentType)" }

    /// 「默认 X」只给探到装着的；注册过的执行器都列，没探到的排在后面、写明。
    func options(for pick: ExecutorPick) -> [Option] {
        let installed = installed ?? []
        func option(_ profile: ExecutorProfile, _ note: String? = nil) -> Option {
            let detail = [profile.type, profile.model.flatMap { $0.isEmpty ? nil : $0 } ?? "默认模型", profile.isDefault ? "类型默认" : nil, note]
            return Option(type: profile.type, executorId: profile.id, label: profile.name, detail: detail.compactMap { $0 }.joined(separator: " · "))
        }
        var options = installed.flatMap { type -> [Option] in
            let main = profiles.first { $0.type == type && $0.isDefault }
            return [Option(type: type, label: "默认 \(type)", detail: main.map { "当前使用 \($0.name)" } ?? "跟随该类型的默认执行器")]
                + profiles.filter { $0.type == type }.map { option($0) }
        }
        options += profiles.filter { !installed.contains($0.type) }.map { option($0, "那台电脑上没检测到") }
        if pick.executorId == nil, !installed.contains(pick.agentType) {
            options.append(Option(type: pick.agentType, label: "默认 \(pick.agentType)", detail: "当前设置 · 没检测到这个 CLI，很可能起不来"))
        }
        return options
    }

    func canUse(_ pick: ExecutorPick) -> Bool {
        pick.executorId.map { id in profiles.contains { $0.id == id } } ?? (installed ?? []).contains(pick.agentType)
    }

    /// 眼下选的在那台电脑上不成立时顺移到哪：先一个装着的，没有就退到注册过的。
    func usable(_ pick: ExecutorPick) -> ExecutorPick {
        if canUse(pick) { return pick }
        if let type = installed?.first { return ExecutorPick(agentType: type) }
        return (profiles.first(where: \.isDefault) ?? profiles.first).map { ExecutorPick(agentType: $0.type, executorId: $0.id) } ?? pick
    }

    /// 真的一个都没有：建出来必然起不来。没探成时不算。
    var isEmpty: Bool { installed?.isEmpty == true && profiles.isEmpty }
}

/// 某个 CLI + 模型能选哪几档智能水平。规则表在 CliPresets.swift（从 shared/src/cli-presets.ts 生成），判法同那边的
/// `resolveReasoningEfforts`。
enum Effort {
    static func label(_ value: String) -> String { value == "persistent" ? "∞ 持续" : value }

    /// `probed` 是 CLI 自己报的，胜过内置规则；空数组是有意义的答案：这个模型没有档位。
    static func levels(_ type: String, model: String?, probed: [String: [String]]? = nil) -> [String] {
        let fallback = CliPresets.efforts[type] ?? []
        guard let model, !model.trimmed.isEmpty else { return fallback }
        let ref = reference(model)
        if let probed, !ref.id.isEmpty, let hit = ref.provider.flatMap({ probed["\($0)/\(ref.id)"] }) ?? probed[ref.id] { return withUltracode(type, hit) }
        let rule = CliPresets.rules.filter { rule in
            rule.types.contains(type) && (rule.provider == nil || rule.provider == ref.provider) && rule.model.map { rule.mode.matches(ref.id, $0) } ?? true
        }.enumerated().max { ($0.element.score, -$0.offset) < ($1.element.score, -$1.offset) }?.element
        return rule.map { withUltracode(type, $0.efforts) } ?? fallback
    }

    private static func reference(_ model: String) -> (provider: String?, id: String) {
        var name = model.trimmed.lowercased()[...]
        if let colon = name.lastIndex(of: ":"), CliPresets.allEfforts.contains(String(name[name.index(after: colon)...])), !name[colon...].contains("/") { name = name[..<colon] }
        let parts = name.split(separator: "/").map(String.init)
        return (parts.count > 1 ? parts.first : nil, parts.last ?? "")
    }

    private static func withUltracode(_ type: String, _ efforts: [String]) -> [String] {
        type == "claude" && efforts.contains("xhigh") && !efforts.contains("ultracode") ? efforts + ["ultracode"] : efforts
    }
}

struct EffortRule: Sendable {
    enum Mode: Sendable {
        case exact, prefix, suffix
        func matches(_ value: String, _ pattern: String) -> Bool {
            switch self {
            case .exact: value == pattern
            case .prefix: value.hasPrefix(pattern)
            case .suffix: value.hasSuffix(pattern)
            }
        }
    }
    var types: [String]
    var provider: String?
    var model: String?
    var mode: Mode = .exact
    var efforts: [String]

    var score: Int {
        (provider == nil ? 0 : 10_000) + (model.map { (mode == .exact ? 3_000 : mode == .prefix ? 2_000 : 1_000) + $0.utf16.count } ?? 0)
    }
}
