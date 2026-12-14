// 用一个 CLI 执行器跑一次性、不带工具的回合，把它说的话收回来。工作回顾的整理（retro/model.ts）和
// Bot 记忆快满时的整理（bot/memory-tidy.ts）共用这一份。
//
// Navi 不直连大模型（llm.ts 头注释），所有推理都走 CLI 执行器。跑法照 chat/execution.ts 的 summary
// 那一路：临时目录里跑（不碰任何项目）、env 摘掉回合身份（它不是任务回合，借来的身份能调
// complete_task）、claude 直接关掉全部工具；别的执行器碰到工具调用当场作废这一次 —— 这种调用只需要
// 读提示词、写文字，要工具说明它跑偏了。
import { mkdtemp, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runEnvForOwner } from "./auth/run-env.js";
import type { AgentExecutor } from "./executors/types.js";
import { waitServiceThaw } from "./runtime-handover-state.js";
import { registerShutdownCleanup } from "./shutdown-resources.js";
import { withoutTurnIdentity } from "./turn-identity.js";

const NO_TOOLS = ["--tools", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--disable-slash-commands", "--no-chrome"];

export interface ToollessRun {
  /** 重启确认里的那一类（`shutdown-resources.ts` 的 kind）。 */
  kind: string;
  /** 重启确认里给人看的名字，同时是报错的主语（「整理回合…」）。 */
  label: string;
  /** 用谁的环境跑（多人模式下的执行器主人；自用模式 null）。 */
  owner: string | null;
  timeoutMs: number;
  maxChars: number;
}

export async function runToollessCli(executor: AgentExecutor, prompt: string, run: ToollessRun): Promise<string> {
  const env = await runEnvForOwner(run.owner, executor.type);
  await waitServiceThaw();
  const cwd = await mkdtemp(join(tmpdir(), `navi-${run.kind}-`));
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
  }, run.timeoutMs);
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => { settle = resolve; });
  // 编号是这一次执行的，从登记到注销不变（重启确认按它比「多出了谁」）。
  const runId = randomUUID();
  const release = registerShutdownCleanup(
    () => [{ kind: run.kind, id: runId, label: `${run.label} ${executor.label}` }],
    () => handle.kill(),
    async () => { handle.kill(); await settled; },
  );
  try {
    let text = "";
    let exitStatus: number | undefined;
    for await (const event of handle.events) {
      if (event.kind === "tool") throw new Error(`${run.label}调用了工具（${event.name.slice(0, 80)}），这一次作废`);
      if (event.kind === "error" && event.level !== "notice") throw new Error(event.message);
      if (event.kind === "text") text += event.text;
      if (event.kind === "done") exitStatus = event.exitStatus;
      if (text.length > run.maxChars) throw new Error(`${run.label}输出过长，已中止`);
    }
    if (timedOut) throw new Error(`${run.label}超过 ${Math.round(run.timeoutMs / 60_000)} 分钟没结束，已中止`);
    if (exitStatus !== 0 && !text.trim()) throw new Error(`${run.label}没正常结束（${exitStatus ?? "无退出状态"}）`);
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
