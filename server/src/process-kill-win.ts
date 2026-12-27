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
// 权限只要「终止 + 查基本信息」(同 taskkill)。.NET 的 `Process.Kill()` 要的是全部权限,真机上有几个
// 进程因此打不开,而只要这两项就打得开。
import { powerShell } from "./platform.js";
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
using System.Runtime.InteropServices;
public static class NaviKill {
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetProcessTimes(IntPtr h, out long born, out long exited, out long kernel, out long user);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(IntPtr h, uint code);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr h);
  public static string Kill(uint pid, long expected) {
    IntPtr h = OpenProcess(0x1001, false, pid);
    if (h == IntPtr.Zero) return "unopened";
    try {
      long born, exited, kernel, user;
      if (!GetProcessTimes(h, out born, out exited, out kernel, out user)) return "unread";
      if (born < expected || born - expected > 9) return "changed";
      TerminateProcess(h, 1);
      return "hit";
    } finally { CloseHandle(h); }
  }
}`;

/**
 * 一批成员各自「核代次 → 下刀」,返回**核对得上、因而动过手**的那些号。
 *
 * 换了代、打不开、代次认不出的都不在里面:一刀没发,它们还在调用方的账上,由收尾那次读数判还在不在。
 * PowerShell 整个没答出来时返回空,同一个道理。
 */
export async function killSameGeneration(members: readonly ProcessMember[]): Promise<number[]> {
  const calls = members.flatMap((m) => {
    const born = fileTimeOf(m.gen);
    return born === null ? [] : [`[Console]::Out.WriteLine('${m.pid} ' + [NaviKill]::Kill(${m.pid}, ${born}))`];
  });
  if (!calls.length) return [];
  const out = await powerShell([
    "$ErrorActionPreference='Stop'", `Add-Type -TypeDefinition @'${KILL_CSHARP}\n'@`, ...calls,
  ].join("\n"));
  return [...out.matchAll(/^(\d+) hit\s*$/gm)].map((m) => Number(m[1]));
}
