// **本机怎么跑一段 PowerShell**:找哪个 exe、脚本怎么递进去、什么时候会占住事件循环。
// 从 platform.ts 搬出来的,使用方照旧从那边 import。
//
// ── 脚本走标准输入,命令行永远是同一条 ──────────────────────────────────────────
//
// 以前整段脚本编码后放在命令行上(`-EncodedCommand`)。Windows 创建进程时要先把命令行交给杀毒软件查,
// 查完 `CreateProcess` 才返回 —— 这一段是**同步**的,异步的 `execFile` 也逃不掉。真机
// (2026-12-27,Defender)上:
//
//   · 每换一条没见过的命令行:280~560 毫秒(我们的脚本里带着进程号、圈名,所以几乎每次都是新的);
//   · 同一条命令行第二次起:3~12 毫秒,隔两分钟再起也一样。这份「见过」按发起的进程算,同一个进程里
//     哪条线程起的都算数。
//
// 所以命令行只留一句固定的「读标准输入、照着跑」,脚本从管道递。
//
// 剩下的是头一次:每个 Navi 进程总要付一遍。`warmPowerShell` 在工作线程里先起一次,那几百毫秒停的
// 是那条线程。
import { execFile, execFileSync } from "node:child_process";
import { Worker } from "node:worker_threads";

// 不用 `[Console]::In`:它按控制台代码页解码,脚本里的中文路径会变乱码。
const RUN_STDIN = ["-NoProfile", "-NonInteractive", "-Command",
  "& ([scriptblock]::Create((New-Object IO.StreamReader([Console]::OpenStandardInput(),[Text.Encoding]::UTF8)).ReadToEnd()))"];

/** 优先 PowerShell 7(pwsh),回退 Windows PowerShell 5.1。 */
const CANDIDATES = ["pwsh.exe", "powershell.exe"];
const PROBE_TIMEOUT_MS = 10_000;

let cachedShell: string | null | undefined;

/** 本机可用的 PowerShell。没探过就当场同步探一次 —— 走得了异步的调用方用 `findPowerShell`。 */
export function powerShellExe(): string | null {
  if (cachedShell !== undefined) return cachedShell;
  cachedShell = null;
  for (const candidate of CANDIDATES) {
    try {
      execFileSync(candidate, RUN_STDIN, {
        input: "", stdio: ["pipe", "ignore", "ignore"], timeout: PROBE_TIMEOUT_MS, windowsHide: true,
      });
      cachedShell = candidate;
      break;
    } catch {
      /* 试下一个 */
    }
  }
  return cachedShell;
}

/** 一条要预热的命令行:`file` 和 `args` 得跟真起的时候逐字一致。 */
export type PowerShellLaunch = { file: string; args: string[] };

const PROBE_WORKER = `
const { spawnSync } = require("node:child_process");
const { parentPort, workerData: w } = require("node:worker_threads");
const run = (file, args) => spawnSync(file, args, { input: "", stdio: ["pipe", "ignore", "ignore"], timeout: w.timeout, windowsHide: true }).status === 0;
parentPort.postMessage(w.candidates.find((file) => run(file, w.args)) ?? null);
for (const { file, args } of w.also) run(file, args);
`;

let probing: Promise<string | null> | null = null;

function probeInWorker(also: PowerShellLaunch[]): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    const giveUp = () => resolve(powerShellExe());     // 线程起不来:退回当场探,结论一样
    try {
      const worker = new Worker(PROBE_WORKER, {
        eval: true, workerData: { candidates: CANDIDATES, args: RUN_STDIN, timeout: PROBE_TIMEOUT_MS, also },
      });
      worker.once("message", (found: string | null) => {
        worker.unref();                                // 剩下的只是预热,不为它拖住进程退出
        resolve(cachedShell ??= found);
      });
      worker.once("error", giveUp);
      worker.once("exit", giveUp);                     // 答过之后再来的这两声不改结论
    } catch {
      giveUp();
    }
  });
}

/** 同 `powerShellExe`,但探的那一下不占事件循环。 */
async function findPowerShell(): Promise<string | null> {
  return cachedShell !== undefined ? cachedShell : await (probing ??= probeInWorker([]));
}

/** 服务起来之后叫一次:把固定的那条命令行、以及 `also` 里那几条先付掉头一次的检查(见文件头)。 */
export function warmPowerShell(also: PowerShellLaunch[]): void {
  const warming = probeInWorker(also);
  probing ??= warming;
}

/**
 * `-EncodedCommand` 的载荷。导出是因为不止这个文件要跑 PowerShell —— dir-picker.ts 得自己
 * 挑 exe（GUI 对话框要 STA，候选顺序跟这里相反），但编码规则只该有一份。
 */
export function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

/** 同步跑一段 PowerShell,拿 stdout。失败(含 PowerShell 不可用)一律空串。 */
export function powerShellSync(script: string, timeoutMs = 10_000): string {
  const exe = powerShellExe();
  if (!exe) return "";
  try {
    return execFileSync(exe, RUN_STDIN, {
      encoding: "utf8",
      input: script,
      stdio: ["pipe", "pipe", "ignore"],
      timeout: timeoutMs,
      maxBuffer: 16 << 20,
      windowsHide: true,
    });
  } catch {
    return "";
  }
}

/** 异步版本。同样「失败即空串」——系统探测拿不到不该拖垮调用方。 */
export const powerShell = async (script: string, timeoutMs = 10_000): Promise<string> =>
  (await runPowerShell(script, timeoutMs)) ?? "";

/**
 * 同上,但**分得出「它跑完了」和「它出错了」**(`null` = 没答出来)。
 *
 * 需要这一支是因为「出错 + 吐了半截」和「跑完了、就这些」在 `powerShell` 那一支里长得一模
 * 一样,而两者的后果相反:诊断用途拿半截也比没有好,而**进程表**那一路的缺席会被读成「这个
 * 进程不在树上」—— 半截表于是等于把没扫到的后代宣布成不存在(第 5 轮审查 F1 的同一个类)。
 */
export async function runPowerShell(script: string, timeoutMs: number): Promise<string | null> {
  const exe = await findPowerShell();
  if (!exe) return null;
  return new Promise((resolve) => {
    const child = execFile(
      exe, RUN_STDIN,
      { timeout: timeoutMs, maxBuffer: 16 << 20, windowsHide: true },
      (err, stdout) => resolve(err ? null : stdout || ""),
    );
    child?.stdin?.on("error", () => { /* 没读完就退了:由上面的退出码说话 */ });
    child?.stdin?.end(script);
  });
}
