// **Windows:「还是不是那一代」和下刀,在同一个进程句柄上做完。**
//
// 按号下刀之前必须核代次(process-generation.ts),否则号被复用时打的是别人。POSIX 上「核」和「发信号」
// 挨在同一个同步段里就够了;Windows 上照搬这个形状,两头都不成立:
//
//  · **同步换不来原子**。核代次要起一次 PowerShell,下刀是再起一个 `taskkill`。读到启动时刻之后,
//    还隔着前者退出、后者启动,这段时间里号照样可以换主人 —— 事件循环停不停都一样;
//  · **代价却是真的**。每个成员一次 0.6~0.9 秒,整个服务跟着停(真机 2026-12-27:一轮收尾连停 5.2 秒)。
//
// 能把这条缝关上的是句柄:`OpenProcess` 拿到的句柄没关之前,内核不会把这个号分给别人。所以在同一个
// 句柄上读启动时刻、比对、`TerminateProcess`,中间不存在「换了主人」。它因此可以放心异步,也可以一批
// 一起做:每个成员各自开句柄、各自核。
//
// **整棵树也一样**(`KillTree`,给根用)。`taskkill /T` 只认号:根那一代得先在别处核过,核完到它打开目标
// 之间号照样能换主人。这里从核过的根往下走,每一层都先拿住句柄,再在那个句柄上问「你父亲是几号、你什么
// 时候起的」。父亲的句柄还握着,它的号从它出生到现在就只属于它;所以父号对得上、又比父亲晚起的,一定是
// 它生的,不会是号的上一任留下的。
//
// **先把整棵找全、句柄都拿在手里,再动手**。中间那一层常常父亲一退自己也跟着退,它一退,底下那个就再也
// 接不回来了 —— 边找边杀等于自己把路拆掉。动完手再找一遍,补上这期间新派生的,到没有新的为止。有一步
// 没问出来(列不出进程、打不开、读不到父号)就答 `partial`,不冒充整棵都收掉了。正在退的那种系统会拒绝
// 终止、退出码又还没写上,所以 `End` 会等它一小会儿,不把它算成没收掉。
//
// 权限只要「终止 + 查基本信息」(同 taskkill)。.NET 的 `Process.Kill()` 要的是全部权限,真机上有几个
// 进程因此打不开,而只要这两项就打得开。
import { runPowerShell } from "./powershell-run.js";
import type { ProcessGeneration, ProcessMember } from "./process-generation.js";

/** 1601-01-01 到 1970-01-01 之间的 100 纳秒数(Windows 的 FILETIME 从 1601 年起算)。 */
const FILETIME_EPOCH = 116_444_736_000_000_000n;

/**
 * 代次里那段启动时刻(`ConvStart` 出的 UTC、7 位小数)换成 FILETIME。认不出一律 `null` ⇒ 不下刀。
 *
 * 在这边换而不是把文本交给脚本去解析:`Date` 只到毫秒,后四位得按整数加回去;换完只剩数字,拼进脚本
 * 也就没有转义问题。
 */
export function fileTimeOf(gen: ProcessGeneration): bigint | null {
  const m = /^t:(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)\.(\d{7})Z$/.exec(gen);
  const ms = m ? Date.parse(`${m[1]}Z`) : NaN;
  return Number.isNaN(ms) ? null : BigInt(ms) * 10_000n + BigInt(m![2]!) + FILETIME_EPOCH;
}

// 进程表给的时刻只到微秒,内核那份到 100 纳秒,前者是后者截断来的(真机 136 个进程:差值全在 0~9)。
const KILL_CSHARP = `
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class NaviKill {
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetProcessTimes(IntPtr h, out long born, out long exited, out long kernel, out long user);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(IntPtr h, uint code);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int kind, [Out] IntPtr[] info, int size, out int used);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool Process32FirstW(IntPtr snap, ref Entry e);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool Process32NextW(IntPtr snap, ref Entry e);
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct Entry {
    public uint size, usage, pid; public IntPtr heap; public uint module, threads, parent; public int priority; public uint flags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string file;
  }
  static bool Born(IntPtr h, out long born) {
    long exited, kernel, user;
    return GetProcessTimes(h, out born, out exited, out kernel, out user);
  }
  public static string Kill(uint pid, long expected) { return Go(pid, expected, false); }
  public static string KillTree(uint pid, long expected) { return Go(pid, expected, true); }
  static string Go(uint pid, long expected, bool tree) {
    IntPtr h = OpenProcess(0x1001, false, pid);
    if (h == IntPtr.Zero) return "unopened";
    var held = new List<IntPtr>(); held.Add(h);
    try {
      long born;
      if (!Born(h, out born)) return "unread";
      if (born < expected || born - expected > 9) return "changed";
      if (!tree) { TerminateProcess(h, 1); return "hit"; }
      var ours = new Dictionary<uint, long>(); ours[pid] = born;
      bool whole = Gather(ours, held), early = !Running(h);
      for (int done = 0; done < held.Count; ) {
        for (; done < held.Count; done++) whole &= End(held[done]);
        whole &= Gather(ours, held);
      }
      return !whole ? "partial" : early ? "gone" : "hit";
    } finally { foreach (IntPtr one in held) CloseHandle(one); }
  }
  static bool Running(IntPtr h) { uint code; return !GetExitCodeProcess(h, out code) || code == 259; }
  static bool End(IntPtr h) {
    for (int i = 0; i < 50; i++) {
      if (TerminateProcess(h, 1) || !Running(h)) return true;
      System.Threading.Thread.Sleep(20);
    }
    return false;
  }
  static bool Gather(Dictionary<uint, long> ours, List<IntPtr> held) {
    bool whole = true;
    for (bool more = true; more; ) {
      more = false;
      var candidates = Candidates(ours);
      if (candidates == null) return false;
      foreach (uint pid in candidates) {
        IntPtr h = OpenProcess(0x1001, false, pid);
        if (h == IntPtr.Zero) { if (Marshal.GetLastWin32Error() != 87) whole = false; continue; }
        long born, parentBorn; int used; var info = new IntPtr[6];
        bool read = Born(h, out born) && NtQueryInformationProcess(h, 0, info, 6 * IntPtr.Size, out used) == 0;
        if (read && ours.TryGetValue((uint)info[5].ToInt64(), out parentBorn) && born > parentBorn) {
          held.Add(h); ours[pid] = born; more = true;
        } else { CloseHandle(h); if (!read) whole = false; }
      }
    }
    return whole;
  }
  static List<uint> Candidates(Dictionary<uint, long> ours) {
    IntPtr snap = CreateToolhelp32Snapshot(2, 0);
    if (snap == new IntPtr(-1)) return null;
    try {
      var found = new List<uint>();
      var e = new Entry(); e.size = (uint)Marshal.SizeOf(typeof(Entry));
      for (bool ok = Process32FirstW(snap, ref e); ok; ok = Process32NextW(snap, ref e))
        if (ours.ContainsKey(e.parent) && !ours.ContainsKey(e.pid)) found.Add(e.pid);
      return Marshal.GetLastWin32Error() == 18 ? found : null;
    } finally { CloseHandle(snap); }
  }
}`;

/**
 * `hit` 核对得上、动过手(整树:找全的时候根还在,全都收掉了);`gone` 是它,但找全之前根就已经退了,接在根
 * 下面的可能漏看;`partial` 根动过手、底下没查全或没收全;`changed` 号上已经是别人;`unopened`/`unread`
 * 没这个进程、或者不让碰。最后三种一刀没发。
 */
export type KillVerdict = "hit" | "gone" | "partial" | "changed" | "unopened" | "unread";

async function run(op: "Kill" | "KillTree", members: readonly ProcessMember[]): Promise<Map<number, KillVerdict> | null> {
  const calls = members.flatMap((m) => {
    const born = fileTimeOf(m.gen);
    return born === null ? [] : [`[Console]::Out.WriteLine('${m.pid} ' + [NaviKill]::${op}(${m.pid}, ${born}))`];
  });
  if (!calls.length) return new Map();
  const out = await runPowerShell([
    "$ErrorActionPreference='Stop'", `Add-Type -TypeDefinition @'${KILL_CSHARP}\n'@`, ...calls,
  ].join("\n"), 10_000);
  return out === null ? null
    : new Map([...out.matchAll(/^(\d+) (hit|gone|partial|changed|unopened|unread)\s*$/gm)].map((m) => [Number(m[1]), m[2] as KillVerdict]));
}

/**
 * 一批成员各自「核代次 → 下刀」,返回**核对得上、因而动过手**的那些号。
 *
 * 换了代、打不开、代次认不出的都不在里面:一刀没发,它们还在调用方的账上,由收尾那次读数判还在不在。
 * PowerShell 整个没答出来时返回空,同一个道理。
 */
export async function killSameGeneration(members: readonly ProcessMember[]): Promise<number[]> {
  return [...await run("Kill", members) ?? []].flatMap(([pid, verdict]) => verdict === "hit" ? [pid] : []);
}

/**
 * 根连同它名下整棵树(见文件头)。`null` = 没收到答复:PowerShell 可能压根没起来,也可能已经结束了根、
 * 做到一半才断的,两者从这里分不出来 —— 由 executors/root-kill.ts 那本账按「没收完」接着。
 */
export async function killTreeOfGeneration(root: ProcessMember): Promise<KillVerdict | null> {
  return (await run("KillTree", [root]))?.get(root.pid) ?? null;
}
