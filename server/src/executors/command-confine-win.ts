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
// 起法是三层：Navi → node 中转 → PowerShell（现编译下面那段 C#）→ 沙箱里的 cmd。中转是因为哨兵要活过 Navi 重启，得用
// 「没有控制台」的方式起，而 PowerShell 那样起会直接空退（confine-job.ts 里同一组实测）。Navi 记的是中转的 pid：
//  · 收它就收掉整棵树：中转没了 PowerShell 跟着没，PowerShell 手里的作业对象一关，沙箱里的进程（含脱离了父子关系的）
//    全被系统结束，容器和它的临时目录也由系统删掉；
//  · 退出码一层层原样传回来；
//  · 命令从标准输入递进去，读到完整的一行才开工 —— 放行闸就在这里（monitor-spawn.ts），也免得命令和范围出现在进程列表里。
//
// 几处容易想当然的，都是在 Windows 11 26300 上试出来的（test-bot-monitor.ts 逐条真跑）：
//  · 容器自己不挡截屏。单独给一个桌面也不够（它打得开用户那个桌面），得连窗口站一起换掉。
//  · 命名管道不用另外管：没有专门放给应用容器的一律打不开，哪怕它对所有人开放（docker 的就是）。
//  · Git Bash 和它带的 tail、grep 起不来：它要在系统的公共命名区里建东西。替它建好的话，用户自己开着的 Git Bash 用的是同一份。
//  · 注册表里当前用户那一支读得到（写不了），关不掉。
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { encodePowerShellCommand, userShellLaunch } from "../platform.js";
import { realPath } from "./agy-scope-gate.js";
import type { ConfinedLaunch } from "./command-confine.js";
import { securityPolicy, windowsScope, type WindowsScope } from "./command-confine-win-policy.js";
import { agentBaseEnv } from "./spawn.js";
import type { WriteConfinement } from "./write-confine.js";

const LAUNCHER = String.raw`
using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
public static class NaviConfine {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct Startup {
    public int size; public string reserved, desktop, title; public int x, y, width, height, columns, rows, fill, flags;
    public short show, extra; public IntPtr more, input, output, error, attributes;
  }
  [StructLayout(LayoutKind.Sequential)] struct Child { public IntPtr process, thread; public int pid, tid; }
  [StructLayout(LayoutKind.Sequential)] struct Security { public int size; public IntPtr descriptor; public int inherit; }
  [StructLayout(LayoutKind.Sequential)] struct JobLimits {
    public long processTime, jobTime; public uint flags; public UIntPtr minSet, maxSet; public uint active; public UIntPtr affinity;
    public uint priority, scheduling; public ulong io1, io2, io3, io4, io5, io6; public UIntPtr processMemory, jobMemory, peakProcess, peakJob;
  }
  [DllImport("processmodel.dll")] static extern int CreateProcessSecurityEnvironment(byte[] policy, uint size, uint flags, out IntPtr environment);
  [DllImport("processmodel.dll")] static extern void CloseProcessSecurityEnvironment(IntPtr environment);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr kind, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcessW(string file, StringBuilder command, IntPtr process, IntPtr thread, bool inherit, uint flags, byte[] env, string cwd, ref Startup startup, out Child child);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateFileW(string name, uint access, uint share, ref Security security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr GetStdHandle(int which);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr security, IntPtr name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref JobLimits limits, int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr buffer, int size, out int used);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string text, int revision, out IntPtr descriptor, IntPtr size);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateWindowStationW(string name, uint flags, uint access, ref Security security);
  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr GetProcessWindowStation();
  [DllImport("user32.dll", SetLastError = true)] static extern bool SetProcessWindowStation(IntPtr station);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateDesktopW(string name, IntPtr device, IntPtr mode, uint flags, uint access, ref Security security);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool GetUserObjectInformationW(IntPtr handle, int kind, StringBuilder text, int size, out int used);

  static void Need(bool ok, string step) { if (!ok) Fail(Marshal.GetLastWin32Error(), step); }
  static void Fail(int code, string step) { throw new Exception(step + ": " + new Win32Exception(code).Message + " (0x" + code.ToString("x") + ")"); }

  // 只给起它的人和 who；低完整性标签，不然容器里的进程写不了。
  static Security Only(string who) {
    Security security = new Security(); security.size = Marshal.SizeOf(security);
    string text = "D:P(A;;GA;;;" + WindowsIdentity.GetCurrent().User.Value + ")(A;;GA;;;" + who + ")S:(ML;;NW;;;LW)";
    Need(ConvertStringSecurityDescriptorToSecurityDescriptorW(text, 1, out security.descriptor, IntPtr.Zero), "descriptor");
    return security;
  }

  // 单独的窗口站：没有它，容器里截得到用户的屏幕。系统只让普通用户建不带名字的，同一次登录里建的都是同一个。
  static IntPtr Station(out string name) {
    Security security = Only("AC");
    IntPtr station = CreateWindowStationW(null, 0, 0x10000000, ref security); Need(station != IntPtr.Zero, "window station");
    StringBuilder text = new StringBuilder(256); int used;
    Need(GetUserObjectInformationW(station, 2, text, 512, out used), "window station name");
    name = text.ToString();
    return station;
  }

  // 桌面只给这一次运行的身份，进程建出来之后才知道它是谁。
  static void Desktop(IntPtr station, string name, IntPtr process) {
    IntPtr token, buffer = Marshal.AllocHGlobal(1024); int used;
    Need(OpenProcessToken(process, 8, out token), "token");
    Need(GetTokenInformation(token, 31, buffer, 1024, out used), "token identity");
    IntPtr identity = Marshal.ReadIntPtr(buffer);
    if (identity == IntPtr.Zero) throw new Exception("not in a container");
    Security security = Only(new SecurityIdentifier(identity).Value);
    IntPtr mine = GetProcessWindowStation(); Need(SetProcessWindowStation(station), "enter window station");
    IntPtr desktop = CreateDesktopW(name, IntPtr.Zero, IntPtr.Zero, 0, 0x10000000, ref security); int error = Marshal.GetLastWin32Error();
    SetProcessWindowStation(mine);
    if (desktop == IntPtr.Zero) Fail(error, "desktop");
  }

  // 环境变量得自己递：不递的话，系统按注册表给它重建一份，Navi 加的（PATH、哨兵的记号）没了，Navi 去掉的又回来了。
  // %TEMP% 和 %LOCALAPPDATA% 两种情况下都由系统换成这次运行自己的。
  static byte[] Inherited() {
    List<string> entries = new List<string>();
    foreach (DictionaryEntry entry in Environment.GetEnvironmentVariables()) entries.Add(entry.Key + "=" + entry.Value + "\0");
    entries.Sort(StringComparer.OrdinalIgnoreCase);
    return Encoding.Unicode.GetBytes(string.Concat(entries) + "\0");
  }

  static int Launch(byte[] policy, string command) {
    IntPtr environment; int result = CreateProcessSecurityEnvironment(policy, (uint)policy.Length, 0, out environment);
    if (result != 0) Fail(result, "security environment");
    IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero); Need(job != IntPtr.Zero, "job");
    try {
      JobLimits limits = new JobLimits(); limits.flags = 0x2000; // 句柄一关就全部结束
      Need(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)), "job limits");
      Security inherit = new Security(); inherit.size = Marshal.SizeOf(inherit); inherit.inherit = 1;
      IntPtr input = CreateFileW("NUL", 0x80000000, 3, ref inherit, 3, 0, IntPtr.Zero), output = GetStdHandle(-11), error = GetStdHandle(-12);
      Need(SetHandleInformation(output, 1, 1) && SetHandleInformation(error, 1, 1), "output");

      IntPtr size = IntPtr.Zero; InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
      IntPtr attributes = Marshal.AllocHGlobal(size); Need(InitializeProcThreadAttributeList(attributes, 2, 0, ref size), "attributes");
      IntPtr boxed = Marshal.AllocHGlobal(IntPtr.Size); Marshal.WriteIntPtr(boxed, environment);
      Need(UpdateProcThreadAttribute(attributes, 0, (IntPtr)0x20023, boxed, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero), "attach environment");
      // 只有这三个句柄递得进去。
      int count = output == error ? 2 : 3; IntPtr handles = Marshal.AllocHGlobal(3 * IntPtr.Size);
      Marshal.WriteIntPtr(handles, 0, input); Marshal.WriteIntPtr(handles, IntPtr.Size, output); Marshal.WriteIntPtr(handles, 2 * IntPtr.Size, error);
      Need(UpdateProcThreadAttribute(attributes, 0, (IntPtr)0x20002, handles, (IntPtr)(count * IntPtr.Size), IntPtr.Zero, IntPtr.Zero), "attach handles");

      string station, desktop = "navi-" + Guid.NewGuid().ToString("N"); IntPtr place = Station(out station);
      Startup startup = new Startup(); startup.size = Marshal.SizeOf(startup); startup.flags = 0x100; startup.desktop = station + "\\" + desktop;
      startup.input = input; startup.output = output; startup.error = error; startup.attributes = attributes;
      Child child;
      // 先挂起：进了作业对象、桌面也建好了，才让它跑第一条指令。
      Need(CreateProcessW(null, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, true, 0x08080404, Inherited(), null, ref startup, out child), "start");
      try {
        Need(AssignProcessToJobObject(job, child.process), "enter job");
        Desktop(place, desktop, child.process);
        Need(ResumeThread(child.thread) != 0xffffffff, "resume");
      } catch { TerminateProcess(child.process, 1); throw; }
      WaitForSingleObject(child.process, 0xffffffff);
      uint code; Need(GetExitCodeProcess(child.process, out code), "exit code");
      return unchecked((int)code);
    } finally {
      TerminateJobObject(job, 1);
      CloseProcessSecurityEnvironment(environment);
    }
  }

  public static int Run(byte[] policy, string command) {
    try { return Launch(policy, command); }
    catch (Exception problem) {
      byte[] text = Encoding.UTF8.GetBytes("沙箱没起来 " + problem.Message + "\n");
      Console.OpenStandardError().Write(text, 0, text.Length);
      return 1;
    }
  }
}
`;

/** PowerShell 只做三件事：读那一行、编译、跑。编译不了（公司策略锁住了脚本）就是套不上。 */
const HOST = `$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
$job=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine()))|ConvertFrom-Json
Add-Type -TypeDefinition $job.launcher
$env:NAVI_COMMAND=$job.typed
exit [NaviConfine]::Run([Convert]::FromBase64String($job.policy),$job.command)`;

/** node 中转：等到完整的一行才往下走，读到一半就断（Navi 没了）等于没放行。 */
const RELAY = `let line = "";
process.stdin.setEncoding("utf8").on("data", (part) => { line += part; }).on("end", () => {
  if (!line.endsWith("\\n")) process.exit(97);
  const [file, ...args] = process.argv.slice(1);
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

function launch(command: string, scope: WindowsScope): ConfinedLaunch {
  const job = { launcher: LAUNCHER, policy: securityPolicy(scope).toString("base64"), command: commandLine(command), typed: command };
  return {
    file: process.execPath,
    args: ["-e", RELAY, POWERSHELL, "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShellCommand(HOST)],
    env: { PATH: `${agentBaseEnv().PATH ?? ""};${dirname(process.execPath)}` },
    fds: [],
    input: `${Buffer.from(JSON.stringify(job), "utf8").toString("base64")}\n`,
  };
}

let works: boolean | undefined;
/**
 * 真起一次，放行的读得到、里面拒掉的读不到才算数（要半秒多）。系统支不支持，不重启不会变，所以两种结果都记住；
 * 只有没跑完（超时、被杀）的下次再试。
 */
export function securityEnvironmentWorks(): boolean {
  if (works !== undefined) return works;
  const stage = realPath(mkdtempSync(join(tmpdir(), "navi-confine-")));
  try {
    const shut = join(stage, "shut");
    mkdirSync(shut);
    writeFileSync(join(stage, "a.txt"), "open-here");
    writeFileSync(join(shut, "a.txt"), "shut-here");
    const probe = launch(`type "${join(stage, "a.txt")}" & type "${join(shut, "a.txt")}"`, { readable: [stage], denied: [shut] });
    const { status, stdout } = spawnSync(probe.file, probe.args, {
      cwd: stage, env: { ...agentBaseEnv(), ...probe.env }, input: probe.input, encoding: "utf8", timeout: 20_000, windowsHide: true,
    });
    if (status !== null) works = stdout.includes("open-here") && !stdout.includes("shut-here");
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  return works ?? false;
}

export function securityEnvironmentLaunch(command: string, confine: WriteConfinement): ConfinedLaunch {
  return launch(command, windowsScope(confine, agentBaseEnv().PATH ?? ""));
}
