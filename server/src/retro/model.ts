// 整理模型的默认实现：用一个 CLI 执行器跑一次性、不带工具的回合，把它说的话收回来。
//
// Navi 不直连大模型（llm.ts 头注释），所有推理都走 CLI 执行器。用哪个由设置里的 retroExecutorId /
// retroModel / retroReasoningEffort 决定（三件套之一，界面用 ExecutorPickerField 选）；没选、或者选的
// 那个被删了，就降级到 claude 的默认执行器。
//
// 跑法照 chat/execution.ts 的 summary 那一路：临时目录里跑（不碰任何项目）、env 摘掉回合身份
// （它不是任务回合，借来的身份能调 complete_task）、claude 直接关掉全部工具；别的执行器碰到工具调用
// 当场作废这一次 —— 整理只需要读提示词、写 JSON，要工具说明它跑偏了。
import { mkdtemp, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAppSettings } from "../app-settings.js";
import { runEnvForOwner } from "../auth/run-env.js";
import { resolveExecutorFor } from "../executors/index.js";
import { waitServiceThaw } from "../runtime-handover-state.js";
import { registerShutdownCleanup } from "../shutdown-resources.js";
import { withoutTurnIdentity } from "../turn-identity.js";

const TIMEOUT_MS = 6 * 60_000;
const MAX_CHARS = 120_000;
const NO_TOOLS = ["--tools", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--disable-slash-commands", "--no-chrome"];

export async function cliRetroModel(prompt: string): Promise<string> {
  const settings = await getAppSettings();
  const executor = await resolveExecutorFor({
    executorId: settings.retroExecutorId || null,
    type: null,
    model: settings.retroModel || null,
    reasoningEffort: settings.retroReasoningEffort || null,
  });
  const env = await runEnvForOwner(null, executor.type);
  await waitServiceThaw();
  const cwd = await mkdtemp(join(tmpdir(), "navi-retro-"));
  const handle = executor.run({
    cwd,
    prompt,
    extraArgs: executor.type === "claude" ? NO_TOOLS : undefined,
    env: withoutTurnIdentity({ ...env }),
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    handle.kill();
  }, TIMEOUT_MS);
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => { settle = resolve; });
  // 编号是这一次执行的，从登记到注销不变（重启确认按它比「多出了谁」）。
  const run = randomUUID();
  const release = registerShutdownCleanup(
    () => [{ kind: "retro", id: run, label: `工作回顾整理 ${executor.label}` }],
    () => handle.kill(),
    async () => { handle.kill(); await settled; },
  );
  try {
    let text = "";
    let exitStatus: number | undefined;
    for await (const event of handle.events) {
      if (event.kind === "tool") throw new Error(`整理回合调用了工具（${event.name.slice(0, 80)}），这一次作废`);
      if (event.kind === "error" && event.level !== "notice") throw new Error(event.message);
      if (event.kind === "text") text += event.text;
      if (event.kind === "done") exitStatus = event.exitStatus;
      if (text.length > MAX_CHARS) throw new Error("整理回合输出过长，已中止");
    }
    if (timedOut) throw new Error(`整理回合超过 ${TIMEOUT_MS / 60_000} 分钟没结束，已中止`);
    if (exitStatus !== 0 && !text.trim()) throw new Error(`整理回合没正常结束（${exitStatus ?? "无退出状态"}）`);
    return text;
  } finally {
    clearTimeout(timer);
    try {
      handle.kill();
      await handle.cleanup?.();
    } finally {
      release();
      settle();
      await rm(cwd, { recursive: true, force: true });
    }
  }
}
