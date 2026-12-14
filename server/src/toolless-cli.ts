// 用一个 CLI 执行器跑一次性、不带工具的回合，把它说的话收回来。工作回顾的整理（retro/model.ts）和
// Bot 记忆快满时的整理（bot/memory-tidy.ts）共用这一份。
//
// Navi 不直连大模型（llm.ts 头注释），所有推理都走 CLI 执行器。这种调用只需要读提示词、写文字，所以
// 「不能动手」要在**起跑层**保证，不能靠事后看见工具事件再作废 —— 看见的时候命令已经跑完了：
//  · 临时目录里跑，env 摘掉回合身份（它不是任务回合，借来的身份能调 complete_task），也不注入 navi 自己的 MCP
//    （没有回合身份的 navi 调用落到服务端就是本机请求）；
//  · 一律套执行器自己的沙箱（executors/write-confine.ts，范围 bot/confine.ts `sealedConfinement`）：只能写这个
//    临时目录，项目、用户数据、Navi 的数据都读不到，网络不通，审批策略 never（要批的一律拒；用户自己配的 MCP 没在登记里设成免审批的，也一样被拒）；
//  · claude 另外直接关掉全部工具（--tools ""），codex 关不全（工具随版本、插件增减），靠沙箱兜住 —— 实测 codex 0.177.3
//    被诱导去写家目录、读桌面都是「Operation not permitted」；而且被沙箱拒掉的命令在 exec 的事件流里连一条记录都没有，
//    下面那道「看见工具就作废」对它根本看不见，只能靠这一层；
//  · 别的执行器给不了这道保证，缺省拒跑。`allowUnconfined` 只留给工作回顾那条老路（见 retro/model.ts）。
// 碰到工具事件照样当场作废这一次：要工具说明它跑偏了，答案不可信。
import { mkdtemp, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runEnvForOwner } from "./auth/run-env.js";
import { sealedConfinement } from "./bot/confine.js";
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
  /** 关不掉工具、套不上沙箱的执行器也照跑。缺省 false = 拒跑。 */
  allowUnconfined?: boolean;
}

/** 起跑层能保证「只能写自己的临时目录」的执行器。 */
const CONFINABLE = new Set(["claude", "codex"]);

export async function runToollessCli(executor: AgentExecutor, prompt: string, run: ToollessRun): Promise<string> {
  const confinable = CONFINABLE.has(executor.type);
  if (!confinable && !run.allowUnconfined) {
    throw new Error(`${run.label}只能用 claude 或 codex：${executor.label} 没法在起跑时关掉工具、关进沙箱`);
  }
  const env = await runEnvForOwner(run.owner, executor.type);
  await waitServiceThaw();
  const cwd = await mkdtemp(join(tmpdir(), `navi-${run.kind}-`));
  let handle: ReturnType<AgentExecutor["run"]>;
  try {
    handle = executor.run({
      cwd,
      prompt,
      extraArgs: executor.type === "claude" ? NO_TOOLS : undefined,
      env: withoutTurnIdentity({ ...env }),
      withoutNaviMcp: true,
      ...(confinable ? { confine: await sealedConfinement(cwd) } : {}),
    });
  } catch (error) {
    await rm(cwd, { recursive: true, force: true });
    throw error;
  }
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
