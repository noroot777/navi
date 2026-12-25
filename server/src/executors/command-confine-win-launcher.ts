// Windows 那层沙箱的启动器（command-confine-win.ts 把它递给 PowerShell 现编译）：建身份、起进程、等它结束、收干净。

/** 这台 Windows 没有这套沙箱时的退出码；别的原因没起来是 1。 */
export const UNSUPPORTED = 78;
/** 沙箱起来了，但上一次留下的身份没收掉：这一行以它开头。 */
export const LEFTOVER = "上次的沙箱身份没收掉";

export const LAUNCHER = String.raw`
using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;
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
  [DllImport("userenv.dll", CharSet = CharSet.Unicode)] static extern int DeleteAppContainerProfile(string name);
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
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetTokenInformation(IntPtr token, int kind, ref IntPtr value, int size);
  [DllImport("advapi32.dll")] static extern int RegQueryInfoKeyW(SafeRegistryHandle key, IntPtr a, IntPtr b, IntPtr c, IntPtr d, IntPtr e, IntPtr f, IntPtr g, IntPtr h, IntPtr i, IntPtr j, out long written);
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

  /** 这个进程的容器身份。 */
  static string Container(IntPtr process) {
    IntPtr token, buffer = Marshal.AllocHGlobal(1024); int used;
    Need(OpenProcessToken(process, 8, out token), "token");
    Need(GetTokenInformation(token, 31, buffer, 1024, out used), "token identity");
    IntPtr identity = Marshal.ReadIntPtr(buffer);
    if (identity == IntPtr.Zero) throw new Exception("not in a container");
    return new SecurityIdentifier(identity).Value;
  }

  // 桌面只给这一次运行的身份，进程建出来之后才知道它是谁。
  static void Desktop(IntPtr station, string name, string identity) {
    Security security = Only(identity);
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

  // 系统给每次运行建一个身份（注册表里登记，%LOCALAPPDATA%\Packages 里一个 sandbox.* 目录），跑完由系统收走。可是建到一半失败时
  // 它不收，也不说建的是哪个；停电也会留下。所以自己记账（Book），**只删账上有名字的**，别的一个不碰：
  //  · 建成了的：从进程自己的令牌里问出名字，记上。
  //  · 没建成的：建之前先记下「现在要建了、已有这些」，失败后只有一个对得上才记到账上、收走 —— 之前没有、就在这一段时间里
  //    冒出来、所属组是 Mark（登记那一项的所属组取自进程令牌，建的那一刻换成它）。对得上的不止一个就说不清是谁的，都留着。
  //  · 建到一半启动器没了：那条「现在要建了」还在，下一次起的时候照同样的办法认。
  // 在用的那些，起它的进程各拿着一个同名的事件。看、建、记都在同一把锁里。
  const string Book = @"Software\Navi\Sandboxes", Pending = "pending";
  const string Storage = @"Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppContainer\Storage";
  const string Mappings = @"Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppContainer\Mappings";
  const string Mark = "S-1-5-11"; // 已登录的用户：每个令牌里都有，平常没有程序拿它当自己的所属组
  static readonly string Ours = "Global\\navi-confine-" + WindowsIdentity.GetCurrent().User.Value;
  static EventWaitHandle alive; // 拿到这个进程结束
  static bool absent;

  static List<string> Identities() {
    using (RegistryKey all = Registry.CurrentUser.OpenSubKey(Storage))
      return all == null ? new List<string>() : new List<string>(all.GetSubKeyNames()).FindAll(name => name.StartsWith("sandbox.", StringComparison.OrdinalIgnoreCase));
  }

  static bool Exists(string identity) {
    using (RegistryKey one = Registry.CurrentUser.OpenSubKey(Storage + "\\" + identity)) return one != null;
  }

  /** 所属组是 Mark、登记时间落在这一段里。 */
  static bool Fits(string identity, long from, long until) {
    try {
      using (RegistryKey one = Registry.CurrentUser.OpenSubKey(Storage + "\\" + identity, RegistryKeyPermissionCheck.ReadSubTree, RegistryRights.ReadKey)) {
        long at;
        return one != null && one.GetAccessControl(AccessControlSections.Group).GetGroup(typeof(SecurityIdentifier)).Value == Mark
          && RegQueryInfoKeyW(one.Handle, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out at) == 0
          && at >= from && at <= until;
      }
    } catch (IOException) { return false; } catch (SecurityException) { return false; } catch (UnauthorizedAccessException) { return false; } // 正好在被系统收走
  }

  static bool InUse(string identity) {
    try { EventWaitHandle.OpenExisting(Ours + "-" + identity, EventWaitHandleRights.Synchronize).Close(); return true; }
    catch (WaitHandleCannotBeOpenedException) { return false; }
    catch (UnauthorizedAccessException) { return true; }
  }

  /** 把没建成的那一个认到账上，销掉「现在要建了」。 */
  static void Claim(RegistryKey book, long until) {
    string[] pending = book.GetValue(Pending) as string[];
    if (pending == null) return;
    long from = long.Parse(pending[0]);
    List<string> before = new List<string>(pending), found = Identities().FindAll(name => !before.Contains(name) && Fits(name, from, Math.Min(until, from + 100000000L))); // 十秒
    if (found.Count == 1) book.SetValue(found[0], "");
    book.DeleteValue(Pending, false);
  }

  /** 收掉账上没人在用的；收不掉的留在账上，下次再收。返回收不掉的那几个。 */
  static string Sweep(RegistryKey book) {
    string left = "";
    foreach (string identity in book.GetValueNames()) {
      if (identity == Pending || InUse(identity)) continue;
      int result = Exists(identity) ? DeleteAppContainerProfile(identity) : 0;
      if (!Exists(identity)) book.DeleteValue(identity, false);
      else left += "; " + identity + " not removed (0x" + result.ToString("x") + ")";
    }
    return left;
  }

  static IntPtr Create(byte[] policy) {
    IntPtr environment, token, usual = Marshal.AllocHGlobal(1024), mark = Marshal.AllocHGlobal(68); int used, result;
    byte[] sid = new byte[68]; new SecurityIdentifier(Mark).GetBinaryForm(sid, 0); Marshal.Copy(sid, 0, mark, 68);
    Need(OpenProcessToken(new IntPtr(-1), 0x88, out token), "own token");
    Need(GetTokenInformation(token, 5, usual, 1024, out used), "own group");
    IntPtr group = Marshal.ReadIntPtr(usual);
    Need(SetTokenInformation(token, 5, ref mark, IntPtr.Size), "mark");
    try { result = CreateProcessSecurityEnvironment(policy, (uint)policy.Length, 0, out environment); }
    finally { SetTokenInformation(token, 5, ref group, IntPtr.Size); }
    absent = result == 0x78 || result == unchecked((int)0x80070078) || result == unchecked((int)0x80004001); // 有这个接口，但没开
    if (result != 0) Fail(result, "security environment");
    return environment;
  }

  static int Launch(byte[] policy, string command, bool tell) {
    IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero), environment = IntPtr.Zero; Need(job != IntPtr.Zero, "job");
    string identity = null, left = "";
    MutexSecurity rules = new MutexSecurity(); bool fresh;
    rules.AddAccessRule(new MutexAccessRule(WindowsIdentity.GetCurrent().User, MutexRights.FullControl, AccessControlType.Allow));
    using (RegistryKey book = Registry.CurrentUser.CreateSubKey(Book))
    using (Mutex turn = new Mutex(false, Ours, out fresh, rules)) {
      try { if (!turn.WaitOne(15000)) throw new Exception("another sandbox is still being set up"); } catch (AbandonedMutexException) { }
      Child child = new Child();
      try {
        Claim(book, long.MaxValue);
        left = Sweep(book);
        List<string> note = Identities(); note.Insert(0, DateTime.UtcNow.ToFileTimeUtc().ToString());
        book.SetValue(Pending, note.ToArray(), RegistryValueKind.MultiString);
        environment = Create(policy);
        child = Start(environment, job, command, out identity);
        alive = new EventWaitHandle(false, EventResetMode.ManualReset, Ours + "-" + identity);
        book.SetValue(identity, "");
        book.DeleteValue(Pending, false);
      } catch (Exception problem) {
        TerminateJobObject(job, 1);
        if (child.process != IntPtr.Zero) TerminateProcess(child.process, 1);
        if (environment != IntPtr.Zero) CloseProcessSecurityEnvironment(environment);
        if (alive != null) alive.Close();
        Claim(book, DateTime.UtcNow.ToFileTimeUtc());
        left = Sweep(book);
        if (problem is TypeLoadException) throw;
        throw new Exception(problem.Message + left, problem);
      } finally { turn.ReleaseMutex(); }
      if (tell && left != "") Say("${LEFTOVER}" + left);
      try {
        Need(ResumeThread(child.thread) != 0xffffffff, "resume");
        WaitForSingleObject(child.process, 0xffffffff);
        uint code; Need(GetExitCodeProcess(child.process, out code), "exit code");
        return unchecked((int)code);
      } finally {
        TerminateJobObject(job, 1);
        CloseProcessSecurityEnvironment(environment);
        if (!Exists(identity)) book.DeleteValue(identity, false);
      }
    }
  }

  /** 起出来是挂起的：进了作业对象、桌面也建好了，才轮得到它跑第一条指令。 */
  static Child Start(IntPtr environment, IntPtr job, string command, out string identity) {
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
    Need(CreateProcessW(null, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, true, 0x08080404, Inherited(), null, ref startup, out child), "start");
    try {
      Need(AssignProcessToJobObject(job, child.process), "enter job");
      string sid = Container(child.process);
      Desktop(place, desktop, sid);
      using (RegistryKey entry = Registry.CurrentUser.OpenSubKey(Mappings + "\\" + sid)) identity = entry == null ? null : entry.GetValue("Moniker") as string;
      if (identity == null) throw new Exception("identity");
    } catch { TerminateProcess(child.process, 1); throw; }
    return child;
  }

  static void Say(string line) {
    byte[] text = Encoding.UTF8.GetBytes(line + "\n");
    Console.OpenStandardError().Write(text, 0, text.Length);
  }

  /** tell = 顺带说出上次没收掉的身份。只有试跑那一次要：哨兵的输出每多一行都会叫醒 Bot。 */
  public static int Run(byte[] policy, string command, bool tell) {
    try { return Launch(policy, command, tell); }
    catch (Exception problem) {
      Say("沙箱没起来 " + problem.Message);
      return absent || problem is TypeLoadException ? ${UNSUPPORTED} : 1;
    }
  }
}
`;
