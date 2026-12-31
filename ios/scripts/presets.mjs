// 从 shared/src/cli-presets.ts 生成 Core/CliPresets.swift。跑：node ios/scripts/presets.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { source } from "./shared-source.mjs";

const FILE = fileURLToPath(new URL("../Core/CliPresets.swift", import.meta.url));

export async function render() {
  const { AGENT_TYPES } = await source("shared/src/index.ts");
  const presets = await source("shared/src/cli-presets.ts");
  const text = JSON.stringify;
  const list = (values) => `[${values.map(text).join(", ")}]`;
  const table = (rows) => (rows.length ? `[\n${rows.map(([key, value]) => `        ${text(key)}: ${value},`).join("\n")}\n    ]` : "[:]");
  const rule = ({ types, match, efforts }) => {
    const parts = [`types: ${list(types)}`];
    if (match.provider) parts.push(`provider: ${text(match.provider)}`);
    if (match.model) parts.push(`model: ${text(match.model)}`);
    if (match.mode && match.mode !== "exact") parts.push(`mode: .${match.mode}`);
    return `        EffortRule(${[...parts, `efforts: ${list(efforts)}`].join(", ")}),`;
  };
  return `// 由 ios/scripts/presets.mjs 从 shared/src/cli-presets.ts 生成，下次生成会整份覆盖。

enum CliPresets {
    static let agentTypes = ${list(AGENT_TYPES)}

    /// 问不到 CLI 自己的清单时拿它顶着。
    static let models: [String: [String]] = ${table(AGENT_TYPES.map((type) => [type, list(presets.CLI_MODEL_PRESETS[type])]))}

    /// 不知道是哪个模型时给的档位。
    static let efforts: [String: [String]] = ${table(AGENT_TYPES.map((type) => [type, list(presets.resolveReasoningEfforts(type).efforts)]))}

    static let allEfforts: Set<String> = ${list([...new Set(Object.values(presets.REASONING_EFFORT_VALUES).flat())])}

    static let effortDetail: [String: String] = ${table(Object.entries(presets.REASONING_EFFORT_DETAIL).map(([key, value]) => [key, text(value)]))}

    static let rules: [EffortRule] = [
${presets.MODEL_EFFORT_RULES.map(rule).join("\n")}
    ]
}
`;
}

export const upToDate = async () => readFileSync(FILE, "utf8") === (await render());

if (process.argv[1] === fileURLToPath(import.meta.url)) writeFileSync(FILE, await render());
