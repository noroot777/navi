// 一次性、不带工具的模型调用：把提示词交给一个 CLI 执行器，收回它说的话。不是任务回合，不落会话。
//
// Navi 不直连大模型（llm.ts 头注释），所有推理都走 CLI 执行器。工作回顾的整理（retro/model.ts）和
// Bot 对话的压缩（bot/context-compact.ts）都走这里，差别只在用哪个执行器、在哪个目录、要不要沙箱（封死的那一种
// 在 toolless-cli.ts：工作回顾、Bot 记忆的近义核对和整理）。
//
// 跑法照 chat/execution.ts 的 summary 那一路：env 摘掉回合身份（它不是任务回合，借来的身份能调
// complete_task）、claude 直接关掉全部工具；别的执行器碰到工具调用当场作废这一次 —— 这类调用只需要
// 读提示词、写字，要工具说明它跑偏了。
import { randomUUID } from "node:crypto";
import type { AgentExecutor } from "./executors/types.js";
import type { WriteConfinement } from "./executors/write-confine.js";
import { waitServiceThaw } from "./runtime-handover-state.js";
import { registerShutdownCleanup } from "./shutdown-resources.js";
import { withoutTurnIdentity } from "./turn-identity.js";

const NO_TOOLS = ["--tools", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--disable-slash-commands", "--no-chrome"];

export interface ToollessRun {
  executor: AgentExecutor;
  prompt: string;
  cwd: string;
  env: Record<string, string | undefined>;
  /** 给了就在这个只读沙箱里跑（Bot：提示词里是对话原文，万一它跑偏去调工具，也出不了家目录）。 */
  confine?: WriteConfinement;
  /** 不注入 navi 自己的 MCP（封死的那一种，见 toolless-cli.ts）。 */
  withoutNaviMcp?: boolean;
  /** 关机清单里的那一类（`retro`、`bot-context`）和它的说法。 */
  kind: string;
  label: string;
  /** 叫什么（报错时的主语）。 */
  name: string;
  timeoutMs: number;
  maxChars: number;
  /**
   * 进程没以 0 退出（或压根没报退出状态）时，已经吐出来的字算不算数。缺省不算：输出写到一半断掉的，
   * 前面几段照样可能长得像样，靠格式检查证明不了它写完了（Bot 的摘要就是这样）。只有下游另有办法
   * 认出残缺的调用方才放宽（工作回顾：整段要解析成 JSON，截断的解析不过）。
   */
  acceptUncleanExit?: boolean;
  signal?: AbortSignal;
}

export async function runToolless(run: ToollessRun): Promise<string> {
  const { executor, name } = run;
  const env = withoutTurnIdentity({ ...run.env });
  await waitServiceThaw();
  run.signal?.throwIfAborted();
  const confine = run.confine && (await executor.prepareConfine?.(run.confine, { cwd: run.cwd, env, signal: run.signal }) ?? run.confine);
  await waitServiceThaw();
  run.signal?.throwIfAborted();
  const handle = executor.run({
    cwd: run.cwd,
    prompt: run.prompt,
    extraArgs: executor.type === "claude" ? NO_TOOLS : undefined,
    env,
    ...(confine ? { confine } : {}),
    ...(run.withoutNaviMcp ? { withoutNaviMcp: true } : {}),
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    handle.kill();
  }, run.timeoutMs);
  const abort = () => handle.kill();
  run.signal?.addEventListener("abort", abort, { once: true });
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => { settle = resolve; });
  // 编号是这一次执行的，从登记到注销不变（重启确认按它比「多出了谁」）。
  const id = randomUUID();
  const release = registerShutdownCleanup(
    () => [{ kind: run.kind, id, label: run.label }],
    () => handle.kill(),
    async () => { handle.kill(); await settled; },
  );
  try {
    let text = "";
    let exitStatus: number | undefined;
    for await (const event of handle.events) {
      if (event.kind === "tool") throw new Error(`${name}调用了工具（${event.name.slice(0, 80)}），这一次作废`);
      if (event.kind === "error" && event.level !== "notice") throw new Error(event.message);
      if (event.kind === "text") text += event.text;
      if (event.kind === "done") exitStatus = event.exitStatus;
      if (text.length > run.maxChars) throw new Error(`${name}输出过长，已中止`);
    }
    if (run.signal?.aborted) throw run.signal.reason instanceof Error ? run.signal.reason : new Error(`${name}已停止`);
    if (timedOut) throw new Error(`${name}超过 ${Math.round(run.timeoutMs / 60_000)} 分钟没结束，已中止`);
    if (exitStatus !== 0 && (!run.acceptUncleanExit || !text.trim())) throw new Error(`${name}没正常结束（${exitStatus ?? "无退出状态"}）`);
    return text;
  } finally {
    clearTimeout(timer);
    run.signal?.removeEventListener("abort", abort);
    try {
      handle.kill();
      await handle.cleanup?.();
    } finally {
      release();
      settle();
    }
  }
}
