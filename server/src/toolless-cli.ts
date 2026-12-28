// 在**封死的沙箱**里跑一次性、不带工具的模型调用：工作回顾的整理（retro/model.ts）、Bot 记忆的近义核对和快满时的
// 整理（bot/memory-model.ts）共用这一份。跑法本身（收字、超时、关机登记、碰到工具就作废）在 toolless-run.ts，
// 这里只管「在哪跑、能碰什么」。
//
// 这几种调用只需要读提示词、写文字，提示词里也没有要它去读的文件，所以「不能动手」要在**起跑层**保证，不能靠事后
// 看见工具事件再作废 —— 看见的时候命令已经跑完了：
//  · 临时目录里跑，不注入 navi 自己的 MCP（没有回合身份的 navi 调用落到服务端就是本机请求）；
//  · 一律套执行器自己的沙箱（executors/write-confine.ts，范围 bot/confine.ts `sealedConfinement`）：只能写这个
//    临时目录，项目、用户数据、Navi 的数据都读不到，网络不通，审批策略 never（要批的一律拒；用户自己配的 MCP 没在登记里设成免审批的，也一样被拒）；
//  · claude 另外直接关掉全部工具，codex 关不全（工具随版本、插件增减），靠沙箱兜住 —— 实测 codex 0.177.3
//    被诱导去写家目录、读桌面都是「Operation not permitted」；而且被沙箱拒掉的命令在 exec 的事件流里连一条记录都没有，
//    「看见工具就作废」那一道对它根本看不见，只能靠这一层；
//  · agy 也关不全工具，靠沙箱；它这一轮的配置里一个 MCP 都没有（executors/agy-confine.ts）。它的沙箱默认放开系统临时
//    目录，家目录放在那儿就不止能写自己，所以单独在 Bot 家目录根底下起；
//  · 别的执行器给不了这道保证，一律拒跑（报错带上原因，调用方原样交给用户）。
import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { botAgentTypes } from "@navi/shared/bot";
import { runEnvForOwner } from "./auth/run-env.js";
import { sealedConfinement } from "./bot/confine.js";
import type { AgentExecutor } from "./executors/types.js";
import { BOTS_DIR } from "./paths.js";
import { runToolless } from "./toolless-run.js";

export interface SealedRun {
  /** 重启确认里的那一类（`shutdown-resources.ts` 的 kind）。 */
  kind: string;
  /** 重启确认里给人看的名字，同时是报错的主语（「工作回顾整理…」）。 */
  label: string;
  /** 用谁的环境跑（多人模式下的执行器主人；自用模式 null）。 */
  owner: string | null;
  timeoutMs: number;
  maxChars: number;
  /** 同 toolless-run.ts：没正常退出时已经吐出来的字算不算数，缺省不算。 */
  acceptUncleanExit?: boolean;
}

/** 起跑层能保证「只能写自己的临时目录」的执行器。 */
const CONFINABLE = new Set(["claude", "codex", "antigravity"]);

/** agy 的一次性目录放这儿。进程死在半路会留下，隔天的顺手清掉，清不掉的下次再清。 */
const AGY_SCRATCH = join(BOTS_DIR, ".scratch");
const DAY_MS = 86_400_000;

async function agyScratch(): Promise<string> {
  await mkdir(AGY_SCRATCH, { recursive: true });
  for (const name of await readdir(AGY_SCRATCH)) {
    const old = join(AGY_SCRATCH, name);
    const { mtimeMs } = await stat(old).catch(() => ({ mtimeMs: Infinity }));
    if (Date.now() - mtimeMs > DAY_MS) await rm(old, { recursive: true, force: true }).catch(() => {});
  }
  return AGY_SCRATCH;
}

export async function runToollessCli(executor: AgentExecutor, prompt: string, run: SealedRun): Promise<string> {
  if (!CONFINABLE.has(executor.type)) {
    throw new Error(`${run.label}只能用 claude、codex 或 antigravity：${executor.label} 没法在起跑时关掉工具、关进沙箱，请在设置里换一个`);
  }
  if (!botAgentTypes(process.platform).includes(executor.type)) {
    throw new Error(`${run.label}在 Windows 上只能用 claude：${executor.label} 在 Windows 上没有能用的只读沙箱，请在设置里换一个`);
  }
  const env = await runEnvForOwner(run.owner, executor.type);
  const base = await mkdtemp(join(executor.type === "antigravity" ? await agyScratch() : tmpdir(), `navi-${run.kind}-`));
  // 再套一层：agy 自己的数据放在家目录旁边（agyStateDir），要跟着一起删。
  const cwd = join(base, "work");
  try {
    await mkdir(cwd);
    return await runToolless({
      executor, prompt, cwd, env, confine: await sealedConfinement(cwd), withoutNaviMcp: true,
      kind: run.kind, label: `${run.label} ${executor.label}`, name: run.label,
      timeoutMs: run.timeoutMs, maxChars: run.maxChars, acceptUncleanExit: run.acceptUncleanExit,
    });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}
