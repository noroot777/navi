// 把一条 shell 命令套进系统沙箱：跟 Bot 的回合同一份范围（write-confine.ts 的三层），给 Navi 替 Bot 代跑的命令用（哨兵，
// monitor-spawn.ts）。那些进程不在执行器的沙箱里，不套这一层就等于给 Bot 开了一条绕过只读的路。
//
// macOS 用系统自带的 sandbox-exec，规则在这个文件里；Linux 用 bubblewrap（command-confine-linux.ts）；Windows 用系统自带的
// 进程安全环境（command-confine-win.ts）。哪一种都是先真的能用才算数，用不了就一律拒跑（失败即关闭）。
//
// macOS 的规则默认全拒，只放行跑命令要用的那几样。几处容易想当然的，都是在 macOS 27 上试出来的（test-bot-monitor.ts 逐条真跑）：
//  · 后写的规则说了算，不看谁更具体。所以按路径从短到长写，里层的自然盖住外层。
//  · 比的是解开软链接、按盘上大小写写的真实路径，规则里写别的写法等于没写。
//  · 不通网络：Navi 自己的接口在本机上，自用模式下不带凭证就是主人；docker 之类的本机套接字也能替它改项目。
//  · `process-info*` 要点名拒：默认全拒管不到它，写成只放行 `(target same-sandbox)` 也一样，照样读得到别的进程的环境变量
//    （别的回合的凭证、模型的密钥都在里面）。
//  · 日志文件只放行「看属性」：它是 Navi 打开了递进来的，写不用另外放行，但 node 起来时看不了自己的标准输出就直接崩。
//  · 家目录里几个执行器会自己加载、在沙箱外执行的名字不许写（LOCKED）：命令跟回合同时在跑，起跑前清一遍（agy-confine.ts
//    `setAsideStrays`）挡不住它。
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { bubblewrapLaunch, bubblewrapWorks } from "./command-confine-linux.js";
import { securityEnvironmentAsks, securityEnvironmentLaunch, securityEnvironmentProblem } from "./command-confine-win.js";
import { realPath } from "./agy-scope-gate.js";
import { realIn, spelledScope, type WriteConfinement } from "./write-confine.js";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/** 这台机器上套不套得了。 */
export function commandSandboxAvailable(): boolean {
  switch (process.platform) {
    case "darwin": return existsSync(SANDBOX_EXEC);
    case "linux": return bubblewrapWorks();
    case "win32": return !securityEnvironmentProblem();
    default: return false;
  }
}

/** 套不了的时候，这台机器上具体是哪里不行。 */
export function commandSandboxProblem(): string {
  if (process.platform === "win32") return securityEnvironmentProblem() ?? "";
  return process.platform === "linux" ? "这台 Linux 上 bubblewrap（bwrap）起不来：没装，或者系统不许普通用户建用户命名空间。" : "";
}

/** 关一条命令之前，范围以外还要到盘上问的（withDiskSurvey）。只有 Windows 要问。 */
export const commandSandboxAsks = (): string[] => process.platform === "win32" ? securityEnvironmentAsks() : [];

/** 沙箱里家目录写不写得了：Linux 和 Windows 那两份连家目录也是只读的。 */
export const commandSandboxWritesHome = process.platform === "darwin";
/** 家目录写不了的时候，临时文件写哪（那条命令里的写法）。 */
export const commandSandboxTemp = process.platform === "win32" ? "%TEMP%" : "$TMPDIR";

/** 执行器的配置、钩子、规则文件；`.git` 和 `HEAD` 是因为 CLI 会在工作目录里跑 git，仓库配置里能写要执行的命令。 */
const LOCKED = [
  ".agents", ".agent", "_agents", "_agent", ".gemini", ".claude", ".codex", ".mcp.json", ".git", "HEAD",
  "AGENTS.md", "AGENTS.override.md", "CLAUDE.md", "CLAUDE.local.md", "GEMINI.md",
];

/** 沙箱规则里的字符串。 */
const quoted = (text: string) => `"${text.replace(/[\\"]/g, "\\$&")}"`;
const subpath = (path: string) => `(subpath ${quoted(path)})`;
/** 名字不分大小写地比：macOS 上 `.AGENTS` 就是 `.agents`。 */
const anyCase = (name: string) => [...name].map((char) => /[a-z]/i.test(char) ? `[${char.toLowerCase()}${char.toUpperCase()}]` : `[${char}]`).join("");
const literalPattern = (path: string) => path.replace(/[\\^$.*+?()[\]{}|"]/g, "\\$&");

/** 从 `/` 到 `path` 上一层的每一级目录。 */
function ancestors(path: string): string[] {
  const parent = dirname(path);
  return parent === path ? [] : [...ancestors(parent), parent];
}

export function sandboxProfile(confine: WriteConfinement, logPath: string): string {
  const scope = spelledScope(confine);
  const real = realIn(confine);
  const root = real(scope.root);
  const readable = [...new Set([...scope.dirs, ...scope.files].map(real))].filter((path) => path !== root);
  const opens = new Set([root, ...readable]);
  const denied = [...new Set(scope.denied.map(real))].filter((path) => !opens.has(path));
  const layers = [
    ...denied.map((path) => ({ path, rule: `(deny file-read* file-write* ${subpath(path)})` })),
    ...readable.map((path) => ({ path, rule: `(allow file-read* ${subpath(path)})(deny file-write* ${subpath(path)})` })),
    { path: root, rule: `(allow file-read* file-write* ${subpath(root)})` },
  ].sort((a, b) => a.path.length - b.path.length);
  // 通到开口的每一级目录、软链接看得见属性（列不出内容）：不少程序会从 `/` 起逐级解析路径。
  const steps = [...new Set([...[...opens].flatMap(ancestors), ...scope.links])].map((path) => `(literal ${quoted(path)})`);
  return [
    "(version 1)",
    "(deny default)",
    "(allow process-exec process-fork)",
    "(deny process-info*)",
    "(allow signal (target same-sandbox))",
    "(allow ipc-posix-sem)",
    `(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo"))`,
    `(allow sysctl-read (sysctl-name-prefix "hw.") (sysctl-name-prefix "machdep.cpu.") (sysctl-name-prefix "kern.os") ${
      ["argmax", "hostname", "maxfilesperproc", "ngroups", "secure_kernel", "usrstack64", "version"].map((name) => `(sysctl-name "kern.${name}")`).join(" ")
    } (sysctl-name "vm.loadavg"))`,
    "(allow file-read*)",
    ...layers.map(({ rule }) => rule),
    `(deny file-write* (regex #"^${literalPattern(root)}/(${LOCKED.map(anyCase).join("|")})(/|$)"))`,
    `(allow file-write-data (literal "/dev/null") (literal "/dev/zero"))`,
    `(allow file-read-metadata (literal ${quoted(realPath(logPath))}) ${steps.join(" ")})`,
  ].join("\n");
}

export type ConfinedLaunch = {
  file: string; args: string[]; env: Record<string, string>;
  /** 要递给子进程的描述符，从 4 号排起；起完由调用方关掉。 */
  fds: number[];
  /** 有它：命令不在参数里，起来的进程要从标准输入读到这一行才开工（Windows）。 */
  input?: string;
};

/**
 * 替换 `userShellLaunch`。不走登录 shell：用户的 `.profile` 读不到，每次开头都会多一行报错，那一行就会把 Bot 叫醒；
 * PATH 由 `agentBaseEnv` 补好了。系统临时目录不可写，换成家目录里的一个（shell 的 heredoc 都要用它）。
 */
export function confinedShellLaunch(command: string, confine: WriteConfinement, logPath: string): ConfinedLaunch {
  if (!commandSandboxAvailable()) throw new Error("这台机器上没有能用的系统沙箱，这条命令不能替 Bot 跑");
  if (process.platform === "linux") return bubblewrapLaunch(command, confine);
  if (process.platform === "win32") return securityEnvironmentLaunch(command, confine, logPath);
  const tmp = join(confine.writeRoot, ".tmp");
  mkdirSync(tmp, { recursive: true });
  return {
    file: SANDBOX_EXEC,
    args: ["-p", sandboxProfile(confine, logPath), "/bin/sh", "-c", command],
    env: { TMPDIR: tmp, TMP: tmp, TEMP: tmp },
    fds: [],
  };
}
