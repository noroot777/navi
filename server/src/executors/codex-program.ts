// Linux 上带沙箱跑 codex 时，它自己的程序在沙箱里也得看得见：codex 先进 bubblewrap，再由里面的那个自己收紧系统调用、起命令。
// 装在用户目录里（nvm、npm 全局、独立安装包）时，那一片不进沙箱（codex-paths.ts `linuxTable`），命令一条都起不了。
//
// 程序在哪问它自己：npm、pnpm、mise 各有各的包装，从命令名往下猜不出来。沙箱里的 PATH 上有一个 codex-linux-sandbox，指着真正
// 的程序。每次现问（几毫秒到几十毫秒），升级换了位置也跟得上；顺带就知道了这台机器上它的沙箱起不起得来。
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { resolveLaunch } from "./bin-resolve.js";
import { agentBaseEnv, guardAgentSpawn } from "./spawn.js";
import type { WriteConfinement } from "./write-confine.js";

const ASK = [
  "sandbox", "-c", 'default_permissions="navi_ask"', "-c", 'permissions.navi_ask.filesystem={"/"="read"}',
  "--", "/bin/sh", "-c", 'readlink -f "$(command -v codex-linux-sandbox)"',
];

type Ask = { bin: string; cwd: string; env: Record<string, string | undefined>; signal?: AbortSignal };

async function codexProgram({ bin, cwd, env, signal }: Ask): Promise<{ path: string } | { problem: string }> {
  const gate = guardAgentSpawn(bin);
  const plan = gate.blocked ? null : resolveLaunch(gate.bin, ASK);
  if (!plan) return { problem: `找不到 ${bin} 命令` };
  const { stdout = "", stderr = "", error } = await promisify(execFile)(plan.file, plan.args, { cwd, env: { ...agentBaseEnv(), ...env }, encoding: "utf8", timeout: 10_000, signal })
    .then((out) => ({ ...out, error: null }), (failed: Error & { stdout?: string; stderr?: string }) => ({ stdout: failed.stdout, stderr: failed.stderr, error: failed }));
  const program = stdout.trim().split("\n").at(-1) ?? "";
  if (error || !isAbsolute(program)) return { problem: stderr.trim().split("\n").at(-1) || error?.message || "没有回应" };
  // 安装目录里还有它带的 rg，它把那一处也放进了 PATH。
  const home = dirname(dirname(program));
  return { path: existsSync(join(home, "codex-package.json")) ? home : program };
}

/** 把 codex 自己的程序加进读得到的范围。问不出来：`required` = 这一轮要跑命令，直接抛；不用工具的调用照旧跑。 */
export async function withCodexProgram(confine: WriteConfinement, ask: Ask, required: boolean, platform: NodeJS.Platform = process.platform): Promise<WriteConfinement> {
  if (platform !== "linux") return confine;
  const program = await codexProgram(ask);
  if ("path" in program) return { ...confine, readFiles: [...confine.readFiles ?? [], program.path] };
  if (!required) return confine;
  throw new Error(`codex 在这台 Linux 上不能当 Bot：它的沙箱起不来（${program.problem}）。`
    + "常见的原因是系统不许普通用户建用户命名空间，Ubuntu 23.10 起默认这样；放开之后再发一次就行。");
}
