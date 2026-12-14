// 整理模型的默认实现：用一个 CLI 执行器跑一次性、不带工具的回合，把它说的话收回来（toolless-run.ts）。
//
// 用哪个由设置里的 retroExecutorId / retroModel / retroReasoningEffort 决定（三件套之一，界面用
// ExecutorPickerField 选）；没选、或者选的那个被删了，就降级到 claude 的默认执行器。在临时目录里跑，不碰任何项目。
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAppSettings } from "../app-settings.js";
import { runEnvForOwner } from "../auth/run-env.js";
import { resolveExecutorFor } from "../executors/index.js";
import { runToolless } from "../toolless-run.js";

const TIMEOUT_MS = 6 * 60_000;
const MAX_CHARS = 120_000;

export async function cliRetroModel(prompt: string): Promise<string> {
  const settings = await getAppSettings();
  const executor = await resolveExecutorFor({
    executorId: settings.retroExecutorId || null,
    type: null,
    model: settings.retroModel || null,
    reasoningEffort: settings.retroReasoningEffort || null,
  });
  const env = await runEnvForOwner(null, executor.type);
  const cwd = await mkdtemp(join(tmpdir(), "navi-retro-"));
  try {
    return await runToolless({
      executor, prompt, cwd, env, kind: "retro", label: `工作回顾整理 ${executor.label}`, name: "整理回合",
      timeoutMs: TIMEOUT_MS, maxChars: MAX_CHARS,
      // 沿用整理一直以来的口径：退出不干净但有输出也先收下，残缺的由解析 JSON 那一步拒掉（retro/validate.ts）。
      acceptUncleanExit: true,
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
