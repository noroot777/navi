// Windows 上的那层沙箱（command-confine.ts 分派过来）：系统自带的「进程安全环境」（processmodel.dll 的
// `CreateProcessSecurityEnvironment`，Windows 11 24H2 起、装过 2026 年 8 月之后的更新才有），普通权限就能用。
//
// 它也是应用容器，但读得到哪里由这一次运行自己带的一份路径清单定（command-confine-win-policy.ts），由系统的文件过滤层执行
// —— **不往用户的目录上加任何权限**，所以没有「撤」这回事；看得见的项目里套着的看不见的子项目也拒得住。每次运行一个全新的
// 身份，两个 Bot 之间互相看不见。自己建容器再用目录权限放行那条路试过，不行：要改用户的项目目录，对容器写的拒绝项还不算数。
//
// 比 macOS 那份更紧，跟 Linux 一样**家目录也不能写**：名单上的路径如果是目录联接，系统会解开它，放行的就成了联接指着的地方，
// 而 Bot 自己那一轮同时在跑，随时能在家目录里放一个联接。临时文件写 `%TEMP%`，那是系统给这次运行单独建的，跑完就删。
//
// 起法是三层：Navi → node 中转 → PowerShell（现编译 command-confine-win-launcher.ts 那段 C#）→ 沙箱里的 cmd。中转是因为
// 哨兵要活过 Navi 重启，得用「没有控制台」的方式起，而 PowerShell 那样起会直接空退（confine-job.ts 里同一组实测）。
// Navi 记的是中转的 pid：
//  · 收它就收掉整棵树：中转没了 PowerShell 跟着没，PowerShell 手里的作业对象一关，沙箱里的进程（含脱离了父子关系的）
//    全被系统结束，容器和它的临时目录也由系统删掉；
//  · 退出码一层层原样传回来；
//  · 命令从标准输入递进去，读到完整的一行才开工 —— 放行闸就在这里（monitor-spawn.ts），也免得命令和范围出现在进程列表里；
//  · 命令行里带着脱离壳的记号，重启脚本和桌面版停服务时按它认人、整棵绕开（跟普通哨兵一样，见 monitor-spawn-win.ts）。
//
// 几处容易想当然的，都是在 Windows 11 26300 上试出来的（test-bot-monitor.ts 逐条真跑）：
//  · 容器自己不挡截屏。单独给一个桌面也不够（它打得开用户那个桌面），得连窗口站一起换掉。
//  · 命名管道不用另外管：没有专门放给应用容器的一律打不开，哪怕它对所有人开放（docker 的就是）。
//  · Git Bash 和它带的 tail、grep 起不来：它要在系统的公共命名区里建东西。替它建好的话，用户自己开着的 Git Bash 用的是同一份。
//  · 注册表里当前用户那一支读得到（写不了），关不掉。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DATA_DIR } from "../paths.js";
import { encodePowerShellCommand, userShellLaunch } from "../platform.js";
import { realPath } from "./agy-scope-gate.js";
import type { ConfinedLaunch } from "./command-confine.js";
import { LAUNCHER, UNSUPPORTED } from "./command-confine-win-launcher.js";
import { commandAsks, securityPolicy, windowsScope, type WindowsScope } from "./command-confine-win-policy.js";
import { WINDOWS_WRAP_SUFFIX } from "./detached-win-wrap.js";
import { agentBaseEnv } from "./spawn.js";
import type { WriteConfinement } from "./write-confine.js";

/** PowerShell 只做三件事：读那一行、编译、跑。编译不了（公司策略锁住了脚本）就是套不上。 */
const HOST = `$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
$job=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine()))|ConvertFrom-Json
Add-Type -TypeDefinition $job.launcher
$env:NAVI_COMMAND=$job.typed
exit [NaviConfine]::Run([Convert]::FromBase64String($job.policy),$job.command,$job.notes)`;

/** node 中转：等到完整的一行才往下走，读到一半就断（Navi 没了）等于没放行。第一个参数只是记号，后面的才是要起的程序。 */
const RELAY = `let line = "";
process.stdin.setEncoding("utf8").on("data", (part) => { line += part; }).on("end", () => {
  if (!line.endsWith("\\n")) process.exit(97);
  const [file, ...args] = process.argv.slice(2);
  const host = require("node:child_process").spawn(file, args, { stdio: ["pipe", "inherit", "inherit"], windowsHide: true });
  host.on("error", (error) => { console.error(error.message); process.exit(1); });
  host.on("exit", (code) => process.exit(code ?? 1));
  host.stdin.on("error", () => {});
  host.stdin.end(line);
});`;

const POWERSHELL = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

/**
 * 用户那条命令怎么解释跟普通哨兵同一套（`.ps1` 走 PowerShell，其余走 cmd）。走 cmd 的外面多套一个，先把控制台换成 UTF-8：
 * cmd 只在自己起来的时候看一眼编码，在同一个里换不管用，中文进日志就是乱码。命令经环境变量递给里面那个，外面这个展开它的时候
 * 已经解析完了，`&`、引号一个都不会被它先吃掉。
 */
function commandLine(command: string): string {
  const { file, args, windowsVerbatimArguments } = userShellLaunch(command);
  return windowsVerbatimArguments
    ? `"${file}" /d /s /v:on /c "chcp 65001>nul & "${file}" /d /s /c "!NAVI_COMMAND!""`
    : [`"${file}"`, ...args].join(" ");
}

/** 启动器把没收干净的运行身份写在这里：它活得比 Navi 久，输出又是哨兵的，只能隔着文件说。 */
const NOTES = join(DATA_DIR, "sandbox-left.txt");
let watching: NodeJS.Timeout | undefined;

function logLeftovers(): void {
  const taken = `${NOTES}.reading`;
  try {
    // 先挪走再读，启动器这时候接着写也丢不了；上次挪走了没读成的，这次先读它。
    if (!existsSync(taken)) {
      if (!existsSync(NOTES)) return;
      renameSync(NOTES, taken);
    }
    const lines = new Set(readFileSync(taken, "utf8").split("\n").filter(Boolean));
    rmSync(taken);
    for (const line of lines) console.warn(`[navi] 有沙箱身份没收干净，账上还记着：${line}`);
  } catch { /* 正被占着、读不了，下一趟再来 */ }
}

/** 启动器什么时候写说不准（要排队、要编译），用过沙箱之后就一直隔一阵看一眼。 */
function watchLeftovers(): void {
  watching ??= setInterval(logLeftovers, 30_000).unref();
}

/** `mark` 只出现在中转的命令行里，给停服务的那一头认人用。 */
function launch(command: string, scope: WindowsScope, mark: string): ConfinedLaunch {
  mkdirSync(DATA_DIR, { recursive: true });
  const job = { launcher: LAUNCHER, policy: securityPolicy(scope).toString("base64"), command: commandLine(command), typed: command, notes: NOTES };
  return {
    file: process.execPath,
    args: ["-e", RELAY, mark, POWERSHELL, "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShellCommand(HOST)],
    env: { PATH: `${agentBaseEnv().PATH ?? ""};${dirname(process.execPath)}` },
    fds: [],
    input: `${Buffer.from(JSON.stringify(job), "utf8").toString("base64")}\n`,
  };
}

/** 上一次真起的结果：problem 空着就是能用；没有 retryAt 就是定论，不重启不会变。 */
let probed: { problem: string | null; retryAt?: number; waited?: number } | undefined;

const TOO_OLD = "这台 Windows 还没有要用的系统沙箱：要 Windows 11 24H2 以上，并装过 2026 年 8 月之后的系统更新。";
const RETRY_FIRST = 60_000;
const RETRY_LONGEST = 30 * 60_000;

/** 真起一次（要半秒多），放行的读得到、里面拒掉的读不到才算能用。`again` = 这次没起来是一时的，过一阵值得再试。 */
function probe(): { problem: string | null; again: boolean } {
  const stage = realPath(mkdtempSync(join(tmpdir(), "navi-confine-")));
  try {
    const shut = join(stage, "shut");
    mkdirSync(shut);
    writeFileSync(join(stage, "a.txt"), "open-here");
    writeFileSync(join(shut, "a.txt"), "shut-here");
    const { file, args, env, input } = launch(`type "${join(stage, "a.txt")}" & type "${join(shut, "a.txt")}" & echo all-tried`, { readable: [stage], denied: [shut] }, "probe");
    const { status, stdout, stderr, error } = spawnSync(file, args, {
      cwd: stage, env: { ...agentBaseEnv(), ...env }, input, encoding: "utf8", timeout: 20_000, windowsHide: true,
    });
    if (status === UNSUPPORTED) return { problem: TOO_OLD, again: false };
    if (stdout?.includes("shut-here")) return { problem: "这台 Windows 的系统沙箱起得来，但该拒读的没拦住。", again: false };
    // 走到最后一句才算试完：半路被杀的，没漏读也可能只是还没试到。
    if (status === 0 && stdout.includes("open-here") && stdout.includes("all-tried")) return { problem: null, again: false };
    const said = (stderr ?? "").trim().split(/\r?\n/)[0] || error?.message || `退出码 ${status}`;
    return { problem: `系统沙箱这次没起来（${said.slice(0, 300)}），过一阵会自动再试。`, again: true };
  } finally {
    logLeftovers();
    rmSync(stage, { recursive: true, force: true });
  }
}

/** 套不上的原因，能用就是 null。一时没起来的隔一阵再试，一次比一次隔得久：每次都要占住半秒，最坏二十秒。 */
export function securityEnvironmentProblem(): string | null {
  watchLeftovers();
  if (probed && (probed.retryAt === undefined || Date.now() < probed.retryAt)) return probed.problem;
  const { problem, again } = probe();
  const waited = again ? Math.min((probed?.waited ?? RETRY_FIRST / 2) * 2, RETRY_LONGEST) : undefined;
  probed = { problem, waited, retryAt: waited && Date.now() + waited };
  return problem;
}

/** 算范围之前要到盘上问的。跟算的时候同一份 PATH。 */
export const securityEnvironmentAsks = () => commandAsks(agentBaseEnv().PATH ?? "");

export function securityEnvironmentLaunch(command: string, confine: WriteConfinement, logPath: string): ConfinedLaunch {
  watchLeftovers();
  return launch(command, windowsScope(confine, agentBaseEnv().PATH ?? ""), `${logPath}${WINDOWS_WRAP_SUFFIX}`);
}
