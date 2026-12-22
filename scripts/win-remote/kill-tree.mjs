// 超时之后,怎么才算「那条命令真的没人在动对端工作区了」。
//
// 事后按父链拍快照(Get-CimInstance Win32_Process 沿 ParentProcessId 往下走)这条路,单靠
// 它是**不成立**的:Windows 的父子关系只是一个 PID 字段,中间那层进程一退出,链就断了 ——
// npm 起 node、node 起 tsx 之后自己先退,tsx 就成了「谁的孩子都不是」。等到超时才去拍快照,
// 拍到的只有还连着的那部分;`Process.Kill($true)` 同样是沿现存父链走,一样够不着。
// 实测:root→middle→grandchild,middle 先退,快照里只有 root 一个,杀完还报「已确认全部退出」,
// 而 grandchild 12 秒后照样把产物写进了那个 worktree —— 漏杀之外还给了个相反的健康结论,
// 外面的锁就是凭这句话还回去的。
//
// 所以约束必须在**启动时**就下到内核:Job Object 是 Windows 上唯一「进程一旦加进来,它此后
// 所有后代自动继承、脱链也跑不掉」的容器。用到三件事:
//   ① KILL_ON_JOB_CLOSE —— 句柄一关,容器里的进程全部被杀。这条顺带保住了另一个场景:
//      开发机提前 abort 把终端会话 DELETE 掉时,wrapper 所在的 pwsh 一死,句柄由内核回收,
//      整棵树跟着走,不需要 wrapper 自己还有机会执行清理代码。
//   ② TerminateJobObject —— 超时时一刀切掉整个容器,不关心父链长什么样。
//   ③ BasicAccountingInformation.ActiveProcesses —— 「确认真退干净了」的硬依据:
//      内核直接告诉你容器里还剩几个活的,不用再靠快照自证。
//
// 但 Job 不是万能的,两处退化必须在报告里说实话(见 killTreeLines 的三分支措辞):
//   · Start-Process 返回到 AssignProcessToJobObject 之间有一个几毫秒的窗口,子进程若在这段
//     时间里就 fork 出孙子,那个孙子不在容器里 —— 这种漏网还连在活父链上,由旧的快照路径兜。
//     两条路互补,所以快照那套一条都没删。
//   · Add-Type / CreateJobObject 任何一步失败(老运行时、受限环境),就只剩快照那套。这时候
//     **不许**再说「已确认全部退出」,得写明「脱链后代可能漏网」。
//
// 杀谁,同样不能只凭 PID。两件事实:
//   · 父进程退了,孩子手里的 ParentProcessId 不会清掉,而那个号很快会发给别人(实测连起九百来个
//     进程、两秒就轮回来)。只按父 PID 往下走,早就跟我们无关的进程会被认成后代,然后被逐个补刀。
//     孩子不可能比父亲先出生,所以每条父子关系都拿创建时间核一遍。
//     补刀也不用 `taskkill /T`:它会自己再展开一遍,杀到谁不由这份名单说了算,也报不出来;
//     而且它只认 PID,拍完快照到动手之间号换了人它看不出。这里先攥句柄、核过时间再进名单,一次只杀一个。
//   · 根进程没起起来时 `$__p` 是 $null,而 `-not $null.HasExited` 为真、`[int]$null` 是 0:旧版就这么
//     走进超时分支,从 PID 0 往下拍快照,对着 System、csrss 这些系统进程逐个 taskkill。
//     所以没有根就没有树,这一段整个不进;快照遇到 ≤4 的根也只返回空(0 是 Idle,4 是 System)。
//
// 所有片段都必须是**单行** PowerShell:wrapper 是一整行喂进 PTY 的,任何裸换行都会被当成回车。
import { psq } from "./ps.mjs";

const JOB_CS = `
using System;
using System.Runtime.InteropServices;

namespace WinRemote {
  public static class Job {
    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimit {
      public long PerProcessUserTimeLimit;
      public long PerJobUserTimeLimit;
      public uint LimitFlags;
      public UIntPtr MinimumWorkingSetSize;
      public UIntPtr MaximumWorkingSetSize;
      public uint ActiveProcessLimit;
      public UIntPtr Affinity;
      public uint PriorityClass;
      public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters {
      public ulong ReadOperationCount;
      public ulong WriteOperationCount;
      public ulong OtherOperationCount;
      public ulong ReadTransferCount;
      public ulong WriteTransferCount;
      public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimit {
      public BasicLimit Basic;
      public IoCounters Io;
      public UIntPtr ProcessMemoryLimit;
      public UIntPtr JobMemoryLimit;
      public UIntPtr PeakProcessMemoryUsed;
      public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Accounting {
      public long TotalUserTime;
      public long TotalKernelTime;
      public long ThisPeriodTotalUserTime;
      public long ThisPeriodTotalKernelTime;
      public uint TotalPageFaultCount;
      public uint TotalProcesses;
      public uint ActiveProcesses;
      public uint TotalTerminatedProcesses;
    }

    private const int ExtendedLimitInformation = 9;
    private const int BasicAccountingInformation = 1;
    private const uint KillOnJobClose = 0x2000;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObjectW(IntPtr attrs, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int cls, IntPtr info, uint len);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(IntPtr job, int cls, IntPtr info, uint len, IntPtr returned);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr job, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    // 匿名 job(不给名字),避免撞上机器上别人建的同名容器。
    public static IntPtr Create() {
      IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
      if (job == IntPtr.Zero) return IntPtr.Zero;
      ExtendedLimit limit = new ExtendedLimit();
      limit.Basic.LimitFlags = KillOnJobClose;
      int len = Marshal.SizeOf(typeof(ExtendedLimit));
      IntPtr buf = Marshal.AllocHGlobal(len);
      try {
        Marshal.StructureToPtr(limit, buf, false);
        if (!SetInformationJobObject(job, ExtendedLimitInformation, buf, (uint)len)) {
          CloseHandle(job);
          return IntPtr.Zero;
        }
      } finally {
        Marshal.FreeHGlobal(buf);
      }
      return job;
    }

    public static bool Assign(IntPtr job, IntPtr process) {
      if (job == IntPtr.Zero || process == IntPtr.Zero) return false;
      return AssignProcessToJobObject(job, process);
    }

    // 容器里还活着几个。-1 = 问不出来(没有容器 / 查询失败),跟 0 是两回事,别混。
    public static int Active(IntPtr job) {
      if (job == IntPtr.Zero) return -1;
      int len = Marshal.SizeOf(typeof(Accounting));
      IntPtr buf = Marshal.AllocHGlobal(len);
      try {
        if (!QueryInformationJobObject(job, BasicAccountingInformation, buf, (uint)len, IntPtr.Zero)) return -1;
        Accounting info = (Accounting)Marshal.PtrToStructure(buf, typeof(Accounting));
        return (int)info.ActiveProcesses;
      } finally {
        Marshal.FreeHGlobal(buf);
      }
    }

    public static bool Terminate(IntPtr job) {
      if (job == IntPtr.Zero) return false;
      return TerminateJobObject(job, 1);
    }

    public static void Close(IntPtr job) {
      if (job != IntPtr.Zero) CloseHandle(job);
    }
  }
}
`;

const JOB_B64 = Buffer.from(JOB_CS, "utf8").toString("base64");

/**
 * 建容器。放在 Start-Process **之前**。
 * Add-Type 与 Create 分开 try:同一个 pwsh 会话里重复 Add-Type 会报「类型已存在」,那时候
 * 类型其实是可用的 —— 两句写在一个 try 里就会把可用的容器也一起丢掉。
 */
export const jobPreludeLines = () => [
  `$__job=[IntPtr]::Zero; $__jobok=$false`,
  `try{ Add-Type -TypeDefinition ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(${psq(JOB_B64)}))) -ErrorAction Stop }catch{}`,
  `try{ $__job=[WinRemote.Job]::Create() }catch{ $__job=[IntPtr]::Zero }`,
];

/** 把刚起的进程收进容器。紧跟 Start-Process,中间不许插任何东西 —— 那是漏网窗口。 */
export const jobAssignLine = () =>
  `if($null -ne $__p -and $__job -ne [IntPtr]::Zero){ try{ $__jobok=[WinRemote.Job]::Assign($__job,$__p.Handle) }catch{ $__jobok=$false } }`;

/**
 * 关容器 = 连带杀掉命令跑完后还赖着不走的后代(KILL_ON_JOB_CLOSE)。
 * 正常结束路径也要关:这个工具的语义是「命令回来了 = 对端工作区没人碰了」,留个后台进程
 * 在里面写文件,下一次同步的 git clean 就跟它撞上。
 */
export const jobCloseLine = () =>
  `if($__job -ne [IntPtr]::Zero){ try{ [WinRemote.Job]::Close($__job) }catch{} }`;

/** 命令没起起来(或对端报不出退出码)时的退出码。跟 GNU timeout 一样用 125:「出错的是外面这层」。 */
export const NOT_STARTED = 125;

/**
 * 超时判定 + 杀树 + 确认 + 结论措辞。`$__p` 是被等的进程($null = 没起起来),产出 `$__e`
 * (125 / 124 / 真实退出码)、`$__to`(是不是真超时:命令自己也可能退 124)和 `$__km`
 * (结论文案,只在超时时有内容)。
 */
export const killTreeLines = () => [
  // 名单($__tree)里每个成员记 PID、创建时间和攥住的句柄(Q)。句柄在动手**之前**就开好:攥着它
  // 那个 PID 就发不给别人,所以成员死了照样能当起点,从它往下认孩子;杀的时候也不必再核一遍。
  // 只凭「还活着的成员」往下找是不行的:自己先杀了祖先,没进名单的深层后代就再也找不回来。
  // 开不了句柄(没权限、刚好退了)或对不上创建时间的,Q 是 $null:不杀,只按表里还在不在列残留。
  // CIM 的时间只到微秒,所以按「差不到 1 毫秒」比,不比相等。
  `$__pin={param([int]$__i,$__b) $__q=$null; try{ $__q=[Diagnostics.Process]::GetProcessById($__i); $null=$__q.Handle; if([Math]::Abs(($__q.StartTime-$__b).TotalMilliseconds) -ge 1){ $__q=$null } }catch{ $__q=$null }; [pscustomobject]@{Id=$__i;Born=$__b;Q=$__q}}`,
  // 快照:从名单往下、核过创建时间,一直走到不再增加,返回**新认出来**的成员。层数不设上限:
  // 每一轮至少多认一个,表是有限的,自己会停。$__st 留着最近一次的表,Ok = 这次读到了没有。
  // 直接往管道里吐,**不要**写成 `,@(...)`:外面套了 `@(& $__snap ...)`,再加逗号就多包一层。
  `$__st=@{Rows=@();Ok=$false}`,
  `$__snap={param($__known) $__known=@($__known|Where-Object{ $_.Id -gt 4 -and $null -ne $_.Born }); if($__known.Count -eq 0){ return }; $__a=@(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate -ErrorAction SilentlyContinue|Where-Object{ [int]$_.ProcessId -gt 4 -and $null -ne $_.CreationDate }); $__st.Rows=$__a; $__st.Ok=$__a.Count -gt 0; $__m=@{}; $__old=@{}; foreach($__n in $__known){ if($null -ne $__n.Q -or @($__a|Where-Object{ [int]$_.ProcessId -eq $__n.Id -and $_.CreationDate -eq $__n.Born }).Count -gt 0){ $__m[$__n.Id]=$__n.Born; $__old[$__n.Id]=1 } }; do{ $__add=@($__a|Where-Object{ $__pp=[int]$_.ParentProcessId; $__m.ContainsKey($__pp) -and -not $__m.ContainsKey([int]$_.ProcessId) -and $_.CreationDate -ge $__m[$__pp] }); foreach($__c in $__add){ $__m[[int]$__c.ProcessId]=$__c.CreationDate } }while($__add.Count -gt 0); foreach($__c in $__a){ $__i=[int]$__c.ProcessId; if($__m.ContainsKey($__i) -and -not $__old.ContainsKey($__i)){ & $__pin $__i $__c.CreationDate } }}`,
  // 名单里还活着的:有句柄就问句柄,没有就看最近那张表。
  `$__live={param($__known) foreach($__n in $__known){ if($null -ne $__n.Q){ if(-not $__n.Q.HasExited){ $__n } } elseif(@($__st.Rows|Where-Object{ [int]$_.ProcessId -eq $__n.Id -and $_.CreationDate -eq $__n.Born }).Count -gt 0){ $__n } }}`,
  `$__tree=@(); $__left=@(); $__km=''; $__act=-1; $__to=$false`,
  // 真超时才动手。先把名单拍全、句柄攥好,再落三刀,一刀不如一刀精确,但覆盖面反过来:
  //   ① TerminateJobObject —— 容器内全部,含已经脱链的后代
  //   ② 根进程自己 —— Kill($true) 沿父链整棵树(.NET 5+ / pwsh 7,它自己也核创建时间);
  //      5.1 没有这个重载,抛 MethodException,退回只杀根,后代留给 ③
  //   ③ 回读还活着的(含动手期间才出生的),逐个补刀,至多三遍;还有剩的照实列出来
  // 确认分两路:容器有效就问内核要 ActiveProcesses(硬依据),否则只能回读快照(有盲区)。
  `if($null -eq $__p){ $__e=${NOT_STARTED} } elseif(-not $__p.HasExited){ $__to=$true; $__tree=@([pscustomobject]@{Id=$__p.Id;Born=$__p.StartTime;Q=$__p}); $__tree+=@(& $__snap $__tree); if($__jobok){ try{ $null=[WinRemote.Job]::Terminate($__job) }catch{} }; try{ $__p.Kill($true) }catch{ try{ $__p.Kill() }catch{} }; $null=$__p.WaitForExit(10000); for($__w=0;$__w -lt 4;$__w++){ $__tree+=@(& $__snap $__tree); $__left=@(& $__live $__tree); if($__left.Count -eq 0 -or $__w -eq 3){ break }; foreach($__k in $__left){ try{ $__k.Q.Kill() }catch{} }; Start-Sleep -Milliseconds 500 }; if($__jobok){ for($__w=0;$__w -lt 20;$__w++){ $__act=[WinRemote.Job]::Active($__job); if($__act -le 0){ break }; Start-Sleep -Milliseconds 250 } }; $__e=124 } else { $__e=$__p.ExitCode }`,
  // 结论分五种,分开说 —— 「没杀干净」「确认干净」「压根不知道干不干净」是三件事,
  // 而后者又分「CIM 都不可用」和「只有快照没有容器(脱链后代看不见)」。上一版把最后这种
  // 也写成「已确认全部退出」,于是漏杀的那次给出的是相反的健康结论。
  `if($__to){ if($__left.Count -gt 0){ $__km = ';⚠ 仍有 ' + $__left.Count + ' 个没退出: ' + ((@($__left)|ForEach-Object{$_.Id}) -join ',') + ' —— 它们可能还在动对端工作区,本次之后的结果都不可信' } elseif($__jobok -and $__act -gt 0){ $__km = ';⚠ Job 容器里仍有 ' + $__act + ' 个进程没退出 —— 它们可能还在动对端工作区,本次之后的结果都不可信' } elseif($__jobok -and $__act -eq 0){ $__km = '(Job 容器,快照 ' + $__tree.Count + ' 个进程),已确认容器内全部退出(含脱链后代)' } elseif(-not $__st.Ok){ $__km = ',但既没有 Job 容器也拿不到进程树快照(CIM 不可用),只确认了直接进程已退出' } else { $__km = '(' + $__tree.Count + ' 个进程,Job 容器不可用),只按活父链快照确认 —— 中间进程已退出的脱链后代看不见,可能仍在动对端工作区' } }`,
];
