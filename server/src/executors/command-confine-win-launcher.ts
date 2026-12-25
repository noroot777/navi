// Windows 那层沙箱的启动器（command-confine-win.ts 把它递给 PowerShell 现编译）：建身份、起进程、等它结束、收干净。

/** 这台 Windows 没有这套沙箱时的退出码；别的原因没起来是 1。 */
export const UNSUPPORTED = 78;

export const LAUNCHER = String.raw`
using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using Microsoft.Win32;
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
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool LogonUserW(string user, string domain, string password, int kind, int provider, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool ImpersonateLoggedOnUser(IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool RevertToSelf();
  [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool GetUserProfileDirectoryW(IntPtr token, StringBuilder path, ref int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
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

  // 系统给每次运行建一个身份（注册表里登记，本机应用数据的 Packages 里一个 sandbox.* 目录），跑完由系统收走。可是建到一半失败时
  // 它不收，也不说建的是哪个；停电会留下；临时目录里有文件正被别的程序占着，就只删掉登记、剩下目录。
  // 所以每次运行先找系统领一个记号：新开一次登录会话（没有凭据，也不碰网络），它的会话 SID 是系统现发的，跟别的会话都不重。
  // 顶着它去建，登记和目录的所属组就都是这个 SID，建成、没建成都一样。记号在建之前先记到账上（Book），**只删所属组在账上的**：
  // 是谁建的由系统写在东西上，不靠时间、不靠「刚好多出来一个」去猜。两处都干净了才销账。
  // 在用的那些，起它的进程各拿着一个跟记号同名的事件。收、领、建都在同一把锁里。
  const string Book = @"Software\Navi\Sandboxes";
  const string Storage = @"Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppContainer\Storage";
  static readonly string Ours = "Global\\navi-confine-" + WindowsIdentity.GetCurrent().User.Value;
  static EventWaitHandle alive; // 拿到这个进程结束
  static bool absent;

  /** 系统放身份目录的地方。照账号的实际位置找：环境变量里的用户目录可以是换过的，系统不看它。 */
  static string Packages() {
    IntPtr token; Need(OpenProcessToken(new IntPtr(-1), 8, out token), "own token");
    int size = 1024; StringBuilder profile = new StringBuilder(size); Need(GetUserProfileDirectoryW(token, profile, ref size), "own profile");
    return Path.Combine(profile.ToString(), @"AppData\Local\Packages");
  }

  static string Group(ObjectSecurity security) { return security.GetGroup(typeof(SecurityIdentifier)).Value; }

  /** 登记（folders = 目录）里所属组是这个记号的。还在、却看不出所属组的记进 unclear。 */
  static List<string> Marked(string mark, bool folders, ref string unclear) {
    List<string> found = new List<string>(); string packages = folders ? Packages() : null;
    using (RegistryKey all = Registry.CurrentUser.OpenSubKey(Storage)) {
      string[] names = folders ? Directory.Exists(packages) ? Directory.GetDirectories(packages, "sandbox.*") : new string[0] : all == null ? new string[0] : all.GetSubKeyNames();
      foreach (string path in names) {
        string name = Path.GetFileName(path);
        if (!name.StartsWith("sandbox.", StringComparison.OrdinalIgnoreCase)) continue;
        try {
          if (folders) { if (Group(Directory.GetAccessControl(path, AccessControlSections.Group)) == mark) found.Add(name); }
          else using (RegistryKey one = all.OpenSubKey(name, RegistryKeyPermissionCheck.ReadSubTree, RegistryRights.ReadPermissions))
            if (one != null && Group(one.GetAccessControl(AccessControlSections.Group)) == mark) found.Add(name);
        } catch (Exception problem) {
          bool there = folders; // 正好在被系统收走的不算
          if (folders) there = Directory.Exists(path); else try { using (RegistryKey one = all.OpenSubKey(name)) there = one != null; } catch (Exception) { there = true; }
          if (there) unclear += "; " + name + " unreadable (" + problem.Message + ")";
        }
      }
    }
    return found;
  }

  /** 收掉这个记号的，返回没收干净的；空的就是两处都没有了。 */
  static string Collect(string mark) {
    string ignored = "", left = "";
    List<string> names = Marked(mark, false, ref ignored); names.AddRange(Marked(mark, true, ref ignored));
    Dictionary<string, int> results = new Dictionary<string, int>();
    foreach (string name in names) if (!results.ContainsKey(name)) results[name] = DeleteAppContainerProfile(name);
    names = Marked(mark, false, ref left); names.AddRange(Marked(mark, true, ref left));
    foreach (string name in names) { int result; results.TryGetValue(name, out result); left += "; " + name + " not removed (0x" + result.ToString("x") + ")"; }
    return left;
  }

  static bool InUse(string mark) {
    try { EventWaitHandle.OpenExisting(Ours + "-" + mark, EventWaitHandleRights.Synchronize).Close(); return true; }
    catch (WaitHandleCannotBeOpenedException) { return false; }
    catch (UnauthorizedAccessException) { return true; }
  }

  /** 收掉账上没人在用的；没收干净的留在账上，下次再收。返回没收干净的那些。 */
  static string Sweep(RegistryKey book) {
    string left = "";
    foreach (string mark in book.GetValueNames()) {
      if (InUse(mark)) continue;
      string kept = Collect(mark);
      if (kept == "") book.DeleteValue(mark, false); else left += kept;
    }
    return left;
  }

  /** 领一个记号：新会话的令牌，所属组已经换成它自己的会话 SID。 */
  static IntPtr Session(out string mark) {
    IntPtr token, buffer = Marshal.AllocHGlobal(1024); int used;
    Need(LogonUserW("navi-sandbox", ".", "none", 9, 3, out token), "session"); // 9：照当前用户再开一个会话；名字只会出现在系统的登录记录里
    Need(GetTokenInformation(token, 28, buffer, 1024, out used) && Marshal.ReadInt32(buffer) > 0, "session identity");
    IntPtr sid = Marshal.ReadIntPtr(buffer, IntPtr.Size);
    mark = new SecurityIdentifier(sid).Value;
    Need(SetTokenInformation(token, 5, ref sid, IntPtr.Size), "session group");
    return token;
  }

  static IntPtr Create(byte[] policy, IntPtr session) {
    IntPtr environment; int result;
    Need(ImpersonateLoggedOnUser(session), "enter session");
    try { result = CreateProcessSecurityEnvironment(policy, (uint)policy.Length, 0, out environment); }
    finally { if (!RevertToSelf()) Environment.FailFast("leave session"); }
    absent = result == 0x78 || result == unchecked((int)0x80070078) || result == unchecked((int)0x80004001); // 有这个接口，但没开
    if (result != 0) Fail(result, "security environment");
    return environment;
  }

  /** 建成了的，记号得真的写在两处上：哪天系统改了做法，宁可不跑，也不留下认不出来的。 */
  static void Traceable(string mark) {
    string unclear = "";
    if (Marked(mark, false, ref unclear).Count == 0 || Marked(mark, true, ref unclear).Count == 0) throw new Exception("identity not marked" + unclear);
  }

  static int Launch(byte[] policy, string command, string notes) {
    IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero), environment = IntPtr.Zero; Need(job != IntPtr.Zero, "job");
    string mark, left = "";
    MutexSecurity rules = new MutexSecurity(); bool fresh;
    rules.AddAccessRule(new MutexAccessRule(WindowsIdentity.GetCurrent().User, MutexRights.FullControl, AccessControlType.Allow));
    using (RegistryKey book = Registry.CurrentUser.CreateSubKey(Book))
    using (Mutex turn = new Mutex(false, Ours, out fresh, rules)) {
      try { if (!turn.WaitOne(15000)) throw new Exception("another sandbox is still being set up"); } catch (AbandonedMutexException) { }
      Child child = new Child();
      try {
        left = Sweep(book);
        IntPtr session = Session(out mark);
        alive = new EventWaitHandle(false, EventResetMode.ManualReset, Ours + "-" + mark);
        book.SetValue(mark, "");
        environment = Create(policy, session);
        CloseHandle(session);
        Traceable(mark);
        child = Start(environment, job, command);
      } catch (Exception problem) {
        TerminateJobObject(job, 1);
        if (child.process != IntPtr.Zero) TerminateProcess(child.process, 1);
        if (environment != IntPtr.Zero) CloseProcessSecurityEnvironment(environment);
        if (alive != null) alive.Close();
        left = Sweep(book);
        if (problem is TypeLoadException) throw;
        throw new Exception(problem.Message + left, problem);
      } finally {
        // 没收干净的写给 Navi 去记日志。不从输出走：哨兵的输出每多一行都会叫醒 Bot。写不成也不要紧，账上还在，下次还会说。
        try { if (left != "") File.AppendAllText(notes, left.Substring(2) + "\n"); } catch (Exception) { }
        turn.ReleaseMutex();
      }
      try {
        Need(ResumeThread(child.thread) != 0xffffffff, "resume");
        WaitForSingleObject(child.process, 0xffffffff);
        uint code; Need(GetExitCodeProcess(child.process, out code), "exit code");
        return unchecked((int)code);
      } finally {
        TerminateJobObject(job, 1);
        CloseProcessSecurityEnvironment(environment);
        try {
          string kept = "";
          if (Marked(mark, false, ref kept).Count + Marked(mark, true, ref kept).Count == 0 && kept == "") book.DeleteValue(mark, false);
        } catch (Exception) { } // 账上还在，下次再收；命令的退出码不能因此变
      }
    }
  }

  /** 起出来是挂起的：进了作业对象、桌面也建好了，才轮得到它跑第一条指令。 */
  static Child Start(IntPtr environment, IntPtr job, string command) {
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
      Desktop(place, desktop, Container(child.process));
    } catch { TerminateProcess(child.process, 1); throw; }
    return child;
  }

  static void Say(string line) {
    byte[] text = Encoding.UTF8.GetBytes(line + "\n");
    Console.OpenStandardError().Write(text, 0, text.Length);
  }

  /** notes = 没收干净的身份写到哪个文件里。 */
  public static int Run(byte[] policy, string command, string notes) {
    try { return Launch(policy, command, notes); }
    catch (Exception problem) {
      Say("沙箱没起来 " + problem.Message);
      return absent || problem is TypeLoadException ? ${UNSUPPORTED} : 1;
    }
  }
}
`;
