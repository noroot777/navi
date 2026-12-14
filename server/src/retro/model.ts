// 整理模型的默认实现：用一个 CLI 执行器跑一次性、不带工具的回合（toolless-cli.ts），把它说的话收回来。
//
// 用哪个由设置里的 retroExecutorId / retroModel / retroReasoningEffort 决定（三件套之一，界面用
// ExecutorPickerField 选）；没选、或者选的那个被删了，就降级到 claude 的默认执行器。
// claude / codex 在起跑层关进沙箱；设置里选了别的执行器时照原样不设限地跑（allowUnconfined）——那几家关不掉
// 工具，要不要改成拒跑、换掉设置里的选法，留给工作回顾自己决定，不在这里悄悄改掉它的行为。
import { getAppSettings } from "../app-settings.js";
import { resolveExecutorFor } from "../executors/index.js";
import { runToollessCli } from "../toolless-cli.js";

export async function cliRetroModel(prompt: string): Promise<string> {
  const settings = await getAppSettings();
  const executor = await resolveExecutorFor({
    executorId: settings.retroExecutorId || null,
    type: null,
    model: settings.retroModel || null,
    reasoningEffort: settings.retroReasoningEffort || null,
  });
  return runToollessCli(executor, prompt, {
    kind: "retro", label: "工作回顾整理", owner: null, timeoutMs: 6 * 60_000, maxChars: 120_000, allowUnconfined: true,
  });
}
