// 由 ios/scripts/presets.mjs 从 shared/src/cli-presets.ts 生成，下次生成会整份覆盖。

enum CliPresets {
    static let agentTypes = ["claude", "codex", "antigravity", "gemini", "opencode", "trae", "grok", "kimi", "cursor", "qwen", "qoder", "copilot", "kiro", "kilo", "pi"]

    /// 问不到 CLI 自己的清单时拿它顶着。
    static let models: [String: [String]] = [
        "claude": ["opus", "sonnet", "haiku", "fable"],
        "codex": ["gpt-6.3-astra", "gpt-6-astra", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5", "gpt-5.2"],
        "antigravity": ["gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-4-carbon-low", "gemini-4-carbon-medium", "gemini-4-carbon-high", "gemini-4-hydrogen-low", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-high", "gemini-4-hydrogen-xhigh", "gemini-pro-orchestrator-neon", "gemini-pro-orchestrator", "gemini-pro-orchestrator-argon", "claude-opus-5-5-low", "claude-opus-5-5-medium", "claude-opus-5-5-high", "claude-sonnet-5-5-low", "claude-sonnet-5-5-medium", "claude-sonnet-5-5-high"],
        "gemini": ["auto", "pro", "flash", "flash-lite"],
        "opencode": ["anthropic/claude-opus-4-8", "anthropic/claude-sonnet-4-6", "openai/gpt-5.6", "openai/gpt-5.3-codex", "google/gemini-3.1-pro-preview", "opencode/claude-sonnet-4-6", "opencode/gpt-5.3-codex"],
        "trae": [],
        "grok": ["grok-4.6", "grok-4.5"],
        "kimi": ["kimi-code/k3.1-pro", "kimi-code/k3.1-pro-highspeed", "kimi-code/k3", "kimi-code/k3-256k", "kimi-code/kimi-for-coding", "kimi-code/kimi-for-coding-highspeed"],
        "cursor": ["auto", "grok-4.5", "composer-2.5", "claude-sonnet-5", "claude-opus-5", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gemini-3.1-pro", "gemini-3.6-flash"],
        "qwen": ["qwen3-coder-plus", "qwen3-coder-next", "qwen3.7-plus", "qwen3-max-2026-01-23"],
        "qoder": ["auto", "ultimate", "performance", "efficient", "lite"],
        "copilot": ["auto", "claude-sonnet-4.6", "gpt-5.4", "claude-haiku-4.5", "gpt-5.3-codex", "gemini-3.1-pro-preview", "gemini-3.5-flash", "gemini-3.6-flash", "mai-code-1-flash"],
        "kiro": ["auto", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "claude-opus-5", "claude-opus-4.8", "claude-opus-4.7", "claude-opus-4.6", "claude-opus-4.5", "claude-sonnet-5", "claude-sonnet-4.6", "claude-sonnet-4.5", "claude-sonnet-4", "claude-haiku-4.5", "deepseek-3.2", "minimax-m2.5", "glm-5", "minimax-m2.1", "qwen3-coder-next"],
        "kilo": ["kilo-auto/frontier", "kilo-auto/balanced", "kilo-auto/efficient", "kilo-auto/free", "anthropic/claude-opus-4.7", "anthropic/claude-sonnet-4.6", "openai/gpt-5.4", "google/gemini-3.1-pro-preview"],
        "pi": ["anthropic/claude-opus-4-8", "anthropic/claude-sonnet-4-6", "anthropic/claude-haiku-4-5", "openai/gpt-5.6-sol", "openai/gpt-5.4", "google/gemini-3.1-pro-preview", "google/gemini-3.6-flash"],
    ]

    /// 不知道是哪个模型时给的档位。
    static let efforts: [String: [String]] = [
        "claude": ["low", "medium", "high", "xhigh", "max", "ultracode"],
        "codex": ["low", "medium", "high", "xhigh", "max", "ultra"],
        "antigravity": ["low", "medium", "high", "xhigh", "max"],
        "gemini": [],
        "opencode": ["minimal", "low", "medium", "high", "xhigh", "max"],
        "trae": [],
        "grok": ["low", "medium", "high"],
        "kimi": [],
        "cursor": [],
        "qwen": [],
        "qoder": ["low", "medium", "high", "xhigh", "max"],
        "copilot": ["low", "medium", "high", "xhigh", "max"],
        "kiro": ["low", "medium", "high", "xhigh", "max"],
        "kilo": ["minimal", "low", "medium", "high", "xhigh", "max"],
        "pi": ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    ]

    static let allEfforts: Set<String> = ["low", "medium", "high", "xhigh", "max", "ultracode", "ultra", "persistent", "minimal", "off"]

    static let effortDetail: [String: String] = [
        "xhigh": "超高推理",
        "ultracode": "xhigh + 多智能体工作流编排",
        "ultra": "仅部分模型支持",
        "persistent": "最长 24 小时",
    ]

    static let rules: [EffortRule] = [
        EffortRule(types: ["kimi"], provider: "kimi-code", model: "k3", efforts: ["low", "high", "max"]),
        EffortRule(types: ["kimi"], provider: "kimi-code", model: "k3-256k", efforts: ["low", "high", "max"]),
        EffortRule(types: ["kimi"], provider: "kimi-code", model: "k3.1-pro", efforts: ["low", "high", "max"]),
        EffortRule(types: ["kimi"], provider: "kimi-code", model: "k3.1-pro-highspeed", efforts: ["low", "high", "max"]),
        EffortRule(types: ["kimi"], provider: "kimi-code", model: "kimi-for-coding", efforts: ["low", "high", "max"]),
        EffortRule(types: ["kimi"], provider: "kimi-code", model: "kimi-for-coding-highspeed", efforts: []),
        EffortRule(types: ["codex"], model: "gpt-6.3-astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]),
        EffortRule(types: ["codex"], model: "gpt-6", mode: .prefix, efforts: ["low", "medium", "high", "xhigh", "max", "ultra"]),
        EffortRule(types: ["codex"], model: "gpt-5.6-luna", mode: .prefix, efforts: ["low", "medium", "high", "xhigh", "max"]),
        EffortRule(types: ["codex"], model: "gpt-5.6", mode: .prefix, efforts: ["low", "medium", "high", "xhigh", "max", "ultra"]),
        EffortRule(types: ["codex"], model: "gpt-5.5", mode: .prefix, efforts: ["low", "medium", "high", "xhigh"]),
        EffortRule(types: ["codex"], model: "gpt-5.4", mode: .prefix, efforts: ["low", "medium", "high", "xhigh"]),
        EffortRule(types: ["codex"], model: "gpt-5.3", mode: .prefix, efforts: ["low", "medium", "high", "xhigh"]),
        EffortRule(types: ["codex"], model: "gpt-5.2", mode: .prefix, efforts: ["low", "medium", "high", "xhigh"]),
        EffortRule(types: ["codex"], model: "gpt-5.1", mode: .prefix, efforts: ["low", "medium", "high", "xhigh"]),
        EffortRule(types: ["codex"], model: "gpt-5-", mode: .prefix, efforts: ["low", "medium", "high", "xhigh"]),
        EffortRule(types: ["claude"], model: "haiku", mode: .prefix, efforts: []),
        EffortRule(types: ["claude"], model: "claude-haiku", mode: .prefix, efforts: []),
        EffortRule(types: ["opencode", "kilo"], provider: "anthropic", efforts: ["high", "max"]),
        EffortRule(types: ["opencode", "kilo"], provider: "google", efforts: ["low", "high"]),
        EffortRule(types: ["opencode", "kilo"], provider: "openai", efforts: ["minimal", "low", "medium", "high", "xhigh"]),
        EffortRule(types: ["antigravity"], model: "-low", mode: .suffix, efforts: []),
        EffortRule(types: ["antigravity"], model: "-medium", mode: .suffix, efforts: []),
        EffortRule(types: ["antigravity"], model: "-high", mode: .suffix, efforts: []),
        EffortRule(types: ["antigravity"], model: "-xhigh", mode: .suffix, efforts: []),
    ]
}
