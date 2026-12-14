// codex app-server 请求里的两块拼装：`turn/start` 的输入、`thread/start|resume|fork` 的参数。
// 线程参数里的 `config` 是两份合起来的：只读回合的权限配置档（write-confine.ts），和这一轮的性格 / 思考强度。
import type { CodexAppServerOpts } from "./codex-app-server-contract.js";
import { codexThreadSandbox } from "./write-confine.js";

export const textInput = (text: string) => [{ type: "text", text, text_elements: [] }];

export function threadParams(opts: CodexAppServerOpts, base: Record<string, unknown> = {}): Record<string, unknown> {
  const { config: confined, ...sandbox } = codexThreadSandbox(opts.confine) as { config?: Record<string, unknown> };
  const config = {
    ...confined,
    ...(opts.cliState?.personality ? { personality: opts.cliState.personality } : {}),
    ...(opts.reasoningEffort ? { model_reasoning_effort: opts.reasoningEffort } : {}),
  };
  return {
    ...base,
    cwd: opts.cwd,
    approvalPolicy: "never",
    ...sandbox,
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.cliState?.serviceTier || opts.serviceTier ? { serviceTier: opts.cliState?.serviceTier ?? opts.serviceTier } : {}),
    ...(Object.keys(config).length ? { config } : {}),
  };
}
