// 整理模型的默认实现：用一个 CLI 执行器跑一次性、不带工具的回合（toolless-cli.ts），把它说的话收回来。
//
// 用哪个由设置里的 retroExecutorId / retroModel / retroReasoningEffort 决定（三件套之一，界面用
// ExecutorPickerField 选）；没选、或者选的那个被删了，就降级到 claude 的默认执行器。
// 只能是 claude / codex / agy（Windows 上只有 claude）：整理只该写字，这几家能在起跑层关进沙箱，别的执行器 toolless-cli 拒跑，报错会出现在
// 工作回顾的整理状态里（选了别的就去设置里换掉）。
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
    kind: "retro", label: "工作回顾整理", owner: null, timeoutMs: 6 * 60_000, maxChars: 120_000,
    // 沿用整理一直以来的口径：退出不干净但有输出也先收下，残缺的由解析 JSON 那一步拒掉（retro/validate.ts）。
    acceptUncleanExit: true,
  });
}
