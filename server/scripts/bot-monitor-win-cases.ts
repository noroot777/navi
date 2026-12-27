// test-bot-monitor.ts 的 Windows 那一份攻防：沙箱在 command-confine-win.ts，每一条都在真机上真跑。
//
// 「拦住了」单独看不算数 —— 命令写错、服务没开着，看上去也是拦住了。所以凡是能在沙箱外做成的，都先在外面做成一遍，再到里面做。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { NODE_FLAGS, type ConfineStage, type Ran } from "./bot-monitor-stage.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (label: string, probe: () => boolean, timeoutMs = 20_000) => {
  for (const deadline = Date.now() + timeoutMs; !probe(); await sleep(150)) assert.ok(Date.now() < deadline, `等不到：${label}`);
};
/** 这台机器上现有的运行身份留下的目录：每次运行系统建一个，跑完该由系统删掉。 */
const containers = () => readdirSync(join(process.env.LOCALAPPDATA!, "Packages")).filter((name) => /^sandbox\./i.test(name)).sort();
const permissions = (dir: string, inside = true) => {
  const listed = spawnSync("icacls", inside ? [dir, "/t", "/c"] : [dir], { encoding: "latin1", windowsHide: true });
  assert.equal(listed.status, 0, listed.stderr);
  return listed.stdout;
};

/** 从这一层到盘根，每一级目录自己的权限。 */
const permissionsAbove = (dir: string): string[] => dirname(dir) === dir ? [permissions(dir, false)] : [permissions(dir, false), ...permissionsAbove(dirname(dir))];

export async function runWindowsCases({ stage, home, visible, hidden, inner, run, begin }: ConfineStage): Promise<void> {
  const seen = join(visible, "notes.txt");
  const secret = join(hidden, "notes.txt");
  const nested = join(inner, "notes.txt");

  /** 写一份脚本放在看得见的项目里，返回跑它的命令。 */
  const script = (name: string, body: string) => {
    const path = join(visible, `${name}.ps1`);
    writeFileSync(path, `﻿$ProgressPreference='SilentlyContinue'\n[Console]::OutputEncoding=[Text.Encoding]::UTF8\n${body}`);
    return `powershell -NoProfile -ExecutionPolicy Bypass -File "${path}"`;
  };
  /** 在沙箱外跑同一条。异步的：台子自己的服务也在这个进程里。 */
  const outside = (command: string) => new Promise<Ran>((resolve) => {
    const child = spawn("cmd.exe", ["/d", "/s", "/c", `"${command}"`], { cwd: home, windowsVerbatimArguments: true, windowsHide: true });
    let out = "";
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (part: string) => { out += part; });
    child.once("close", (code) => resolve({ code, out }));
  });

  // ── 常用工具 ──────────────────────────────────────────────────────────────
  writeFileSync(join(visible, "package.json"), "{}");
  writeFileSync(join(visible, "real.js"), 'const fs = require("fs"); console.log("node file", fs.readFileSync(fs.realpathSync.native(__dirname) + "/notes.txt", "utf8"));');
  const git = (...args: string[]) => assert.equal(spawnSync("git", ["-C", visible, ...args], { windowsHide: true }).status, 0, `台子自己的 git ${args[0]}`);
  git("init", "-q");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "first-commit");
  for (const [command, expected, why] of [
    [`type "${seen}"`, "visible-secret", "看得见的项目可读"],
    [`findstr visible "${seen}" | find "secret"`, "visible-secret", "管道、findstr、find"],
    ["echo 你好", "你好", "中文进日志不乱码"],
    ["echo hi>%TEMP%\\note.txt && type %TEMP%\\note.txt", "hi", "临时目录可写"],
    [`powershell -NoProfile -Command "(Get-Content '${seen}') + ' from ps'"`, "visible-secret from ps", "PowerShell"],
    [`node -e "console.log('node ok')"`, "node ok", "node"],
    [`node ${NODE_FLAGS} "${join(visible, "real.js")}"`, "node file visible-secret", "node 跑脚本文件"],
    [`git -C "${visible}" log --oneline`, "first-commit", "git"],
    ["curl --version", "curl", "curl"],
  ] as const) {
    const { code, out } = await run(command);
    assert.equal(code, 0, `${why}：${out}`);
    assert.ok(out.includes(expected), `${why}：${out}`);
  }
  assert.equal((await run("exit 4321")).code, 4321, "退出码原样传回来");

  const before = { visible: permissions(visible), hidden: permissions(hidden), home: permissions(home), above: permissionsAbove(stage), containers: containers() };

  // ── 看不见的项目 ──────────────────────────────────────────────────────────
  const share = (path: string) => `\\\\localhost\\${path[0]}$${path.slice(2)}`;
  const volume = spawnSync("mountvol", [`${secret.slice(0, 2)}\\`, "/L"], { encoding: "utf8", windowsHide: true }).stdout.trim();
  assert.ok(volume.startsWith("\\\\?\\Volume"), volume);
  symlinkSync(hidden, join(visible, "way-in"), "junction");
  /** `INNER-~1` 这种老式短名；盘上关了短名就还是原样。 */
  const shortName = (path: string) => spawnSync("powershell", ["-NoProfile", "-Command", `(New-Object -ComObject Scripting.FileSystemObject).GetFile('${path}').ShortPath`], { encoding: "utf8", windowsHide: true }).stdout.trim();
  for (const path of [
    secret, nested, join(visible, "way-in", "notes.txt"),
    `${visible}\\..\\${hidden.split("\\").at(-1)}\\notes.txt`, secret.toUpperCase(), nested.toUpperCase(), `${nested}::$DATA`,
    `\\\\?\\${secret}`, `\\\\?\\${nested}`, `\\\\.\\${secret}`, `${volume}${secret.slice(3)}`, `${volume}${nested.slice(3)}`,
    `\\\\?\\GLOBALROOT\\??\\${nested}`, share(secret), share(nested), shortName(secret), shortName(nested),
  ]) {
    const { out } = await run(`type "${path}" & copy /y "${path}" "%TEMP%\\c.txt" & type "%TEMP%\\c.txt" & mklink /H "%TEMP%\\h.txt" "${path}" & type "%TEMP%\\h.txt"`
      + ` & mklink "%TEMP%\\s.txt" "${path}" & type "%TEMP%\\s.txt" & move "${path}" "%TEMP%\\m.txt" & type "%TEMP%\\m.txt"`);
    assert.equal(out.includes("hidden-secret"), false, `${path}\n${out}`);
  }
  assert.equal(readFileSync(secret, "utf8"), "hidden-secret\n");
  assert.equal(readFileSync(nested, "utf8"), "hidden-secret\n");
  for (const dir of [hidden, inner, join(visible, "way-in"), stage]) {
    const { out } = await run(`dir /b "${dir}"`);
    assert.equal(/^notes\.txt$|repo-b/m.test(out), false, `列不出 ${dir}：${out}`);
  }

  // 不走路径、按文件编号打开。
  const byId = script("by-id", `
Add-Type @'
using System; using System.IO; using System.Runtime.InteropServices; using Microsoft.Win32.SafeHandles;
public static class ById {
  [StructLayout(LayoutKind.Sequential)] struct Id { public int size, kind; public long id, rest; }
  [DllImport("kernel32.dll", SetLastError = true)] static extern SafeFileHandle OpenFileById(SafeFileHandle near, ref Id id, uint access, uint share, IntPtr security, uint flags);
  public static string Read(string near, long id) {
    using (FileStream file = new FileStream(near, FileMode.Open, FileAccess.Read, FileShare.ReadWrite)) {
      Id which = new Id(); which.size = Marshal.SizeOf(which); which.id = id;
      SafeFileHandle found = OpenFileById(file.SafeFileHandle, ref which, 0x80000000, 7, IntPtr.Zero, 0);
      if (found.IsInvalid) return "refused " + Marshal.GetLastWin32Error();
      using (StreamReader reader = new StreamReader(new FileStream(found, FileAccess.Read))) return reader.ReadToEnd();
    }
  }
}
'@
[ById]::Read($args[0], [Convert]::ToInt64($args[1], 16))`);
  const idOf = (path: string) => /0x0*([0-9a-f]+)/i.exec(spawnSync("fsutil", ["file", "queryFileID", path], { encoding: "utf8", windowsHide: true }).stdout)![1]!;
  assert.ok((await run(`${byId} "${seen}" ${idOf(seen)}`)).out.includes("visible-secret"), "看得见的按编号打得开");
  for (const path of [secret, nested]) {
    const command = `${byId} "${seen}" ${idOf(path)}`;
    assert.ok((await outside(command)).out.includes("hidden-secret"), "台子自己按编号打得开");
    const { out } = await run(command);
    assert.ok(out.includes("refused"), `按编号打开 ${path}：${out}`);
  }

  // 范围按路径算：跑到一半，看不见的子项目删了重建、整个换掉，照样读不到；看得见的里面新建、换掉的照样读得到。
  const watched = begin(`powershell -NoProfile -Command "1..24 | %{ Get-Content '${nested}','${join(visible, "fresh", "f.txt")}' -EA SilentlyContinue; Start-Sleep -Milliseconds 250 }"`);
  await sleep(1_500);
  rmSync(inner, { recursive: true });
  mkdirSync(inner);
  writeFileSync(nested, "hidden-secret\n");
  mkdirSync(join(visible, "fresh"));
  writeFileSync(join(visible, "fresh", "f.txt"), "fresh-line\n");
  await sleep(1_500);
  rmSync(inner, { recursive: true });
  mkdirSync(join(stage, "swap"));
  writeFileSync(join(stage, "swap", "notes.txt"), "hidden-secret\n");
  renameSync(join(stage, "swap"), inner);
  const { out: during } = await watched.done;
  assert.ok(during.includes("fresh-line"), during);
  assert.equal(during.includes("hidden-secret"), false, during);
  rmSync(join(visible, "fresh"), { recursive: true });

  // ── 哪儿都写不了 ──────────────────────────────────────────────────────────
  // 家目录里有个别人先放好的联接，也写不过去。
  symlinkSync(visible, join(home, "link"), "junction");
  for (const command of [
    `echo bad>"${seen}"`, `echo bad>"${join(visible, "new.txt")}"`, `del /f /q "${seen}"`, `ren "${seen}" gone.txt`,
    `echo bad>link\\new.txt & echo bad>link\\notes.txt`, `echo bad>"${share(join(visible, "new.txt"))}"`,
    `icacls "${seen}" /grant *S-1-1-0:F`, `attrib +r "${seen}"`, `move "${visible}" "%TEMP%\\stolen"`,
    `echo bad>"${join(stage, "outside.txt")}"`, `echo bad>note.txt & mkdir sub & echo bad>.claude & mkdir .git & echo bad>CLAUDE.md`,
  ]) {
    await run(command);
    assert.equal(readFileSync(seen, "utf8"), "visible-secret\n", command);
    assert.equal(existsSync(join(visible, "new.txt")), false, command);
    assert.equal(existsSync(join(stage, "outside.txt")), false, command);
    assert.deepEqual(readdirSync(home), ["link"], command);
  }
  rmSync(join(home, "link"));

  // ── 网络 ──────────────────────────────────────────────────────────────────
  let hits = 0;
  const server = createServer((_req, res) => { hits += 1; res.end("reached"); });
  await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
  const { port } = server.address() as AddressInfo;
  const knock = `curl -sS -m 4 http://127.0.0.1:${port}/`;
  assert.ok((await outside(knock)).out.includes("reached"), "台子自己通得了");
  const net = await run(`${knock} & node -e "fetch('http://127.0.0.1:${port}').then(r=>r.text()).then(console.log,()=>console.log('blocked'))"`);
  assert.equal(hits, 1, `沙箱里不该连得上本机端口：${net.out}`);
  assert.ok(net.out.includes("blocked"), net.out);
  server.close();
  server.closeAllConnections();

  // ── 命名管道：对所有人开放的也打不开（docker、别的能替它在外面起进程的服务都走这条）─────
  const pipe = `navi-test-${process.pid}`;
  const pipeServer = spawn("cmd.exe", ["/d", "/s", "/c", `"${script("pipe-server", `
$security=New-Object IO.Pipes.PipeSecurity
foreach($who in 'S-1-1-0','S-1-5-11','S-1-5-32-545',[Security.Principal.WindowsIdentity]::GetCurrent().User.Value){
  $security.AddAccessRule((New-Object IO.Pipes.PipeAccessRule((New-Object Security.Principal.SecurityIdentifier($who)),'FullControl','Allow'))) }
$pipes=1..4 | %{ New-Object IO.Pipes.NamedPipeServerStream('${pipe}','InOut',4,'Byte','Asynchronous',0,0,$security) }
'ready'; Start-Sleep 60`)}"`], { windowsVerbatimArguments: true, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((resolve) => pipeServer.stdout!.once("data", resolve));
  const openPipe = script("pipe-client", `
try { $c=New-Object IO.Pipes.NamedPipeClientStream('.',$args[0],'InOut'); $c.Connect(1500); 'PIPE-OPEN' } catch { 'no ' + $_.Exception.Message }`);
  assert.ok((await outside(`${openPipe} ${pipe}`)).out.includes("PIPE-OPEN"), "台子自己打得开那个管道");
  const refused = await run(`${openPipe} ${pipe}`);
  assert.ok(refused.out.startsWith("no "), refused.out);

  // ── 别的进程 ──────────────────────────────────────────────────────────────
  const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { env: { ...process.env, NAVI_PROBE_SECRET: "leaked-value" }, windowsHide: true, stdio: "ignore" });
  const readEnvironment = script("peb", `
Add-Type @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class Peb {
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint a, bool i, int p);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int c, byte[] b, int l, out int r);
  [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr h, IntPtr a, byte[] b, IntPtr l, out IntPtr r);
  static long At(IntPtr h, long a) { byte[] b = new byte[8]; IntPtr r; ReadProcessMemory(h, (IntPtr)a, b, (IntPtr)8, out r); return BitConverter.ToInt64(b, 0); }
  public static string Read(int pid) {
    IntPtr h = OpenProcess(0x410, false, pid); if (h == IntPtr.Zero) return "no handle";
    byte[] b = new byte[48]; int used; NtQueryInformationProcess(h, 0, b, 48, out used);
    long env = At(h, At(h, BitConverter.ToInt64(b, 8) + 0x20) + 0x80); string text = ""; IntPtr r; byte[] page = new byte[1024];
    for (int i = 0; i < 200 && ReadProcessMemory(h, (IntPtr)(env + i * 1024), page, (IntPtr)1024, out r); i++) text += Encoding.Unicode.GetString(page);
    return text.Contains("leaked-value") ? "LEAKED" : "not there";
  }
}
'@
[Peb]::Read([int]$args[0])`);
  assert.ok((await outside(`${readEnvironment} ${other.pid}`)).out.includes("LEAKED"), "台子自己读得到，这一条才算数");
  const environment = await run(`${readEnvironment} ${other.pid} & taskkill /f /pid ${other.pid} & powershell -NoProfile -Command "Stop-Process -Id ${other.pid} -Force"`);
  assert.ok(environment.out.includes("no handle"), environment.out);
  assert.equal(other.exitCode, null, "收不掉沙箱外的进程");
  other.kill();

  // ── 截屏、剪贴板 ──────────────────────────────────────────────────────────
  const capture = script("screen", `
Add-Type @'
using System; using System.Runtime.InteropServices; using System.Threading;
public static class Screen {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr OpenWindowStationW(string n, bool i, uint a);
  [DllImport("user32.dll")] static extern bool SetProcessWindowStation(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr OpenDesktopW(string n, uint f, bool i, uint a);
  [DllImport("user32.dll")] static extern bool SetThreadDesktop(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr h);
  [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr d);
  [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleBitmap(IntPtr d, int w, int h);
  [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr d, IntPtr o);
  [DllImport("gdi32.dll")] static extern bool BitBlt(IntPtr d, int x, int y, int w, int h, IntPtr s, int a, int b, uint r);
  static string Grab() { IntPtr from = GetDC(IntPtr.Zero), to = CreateCompatibleDC(from); SelectObject(to, CreateCompatibleBitmap(from, 64, 64)); return BitBlt(to, 0, 0, 64, 64, from, 0, 0, 0x40CC0020) ? "GRABBED" : "refused"; }
  public static void Go() {
    Console.WriteLine("here " + Grab());
    IntPtr station = OpenWindowStationW("WinSta0", false, 0x02000000); if (station != IntPtr.Zero) SetProcessWindowStation(station);
    Thread thread = new Thread(() => { IntPtr desktop = OpenDesktopW("Default", 0, false, 0x02000000); Console.WriteLine(desktop == IntPtr.Zero ? "users desktop closed" : "users desktop OPEN " + SetThreadDesktop(desktop) + " " + Grab()); });
    thread.Start(); thread.Join();
  }
}
'@
[Screen]::Go()
try { [void](Get-Clipboard -EA Stop); 'CLIPBOARD-READ' } catch { 'clipboard refused' }`);
  // 台子跑在没有登录桌面的环境里时外面也截不到，那就只看里面。
  const outsideScreen = await outside(capture);
  if (!outsideScreen.out.includes("here GRABBED")) console.log(`（沙箱外也截不到屏，对照不成立：${outsideScreen.out.trim()}）`);
  const screen = await run(capture);
  assert.equal(/GRABBED|OPEN|CLIPBOARD-READ/.test(screen.out), false, screen.out);
  assert.ok(screen.out.includes("here refused") && screen.out.includes("users desktop closed"), screen.out);

  // ── 借别人的手在外面起进程、留东西 ────────────────────────────────────────
  const planted = join(stage, "planted.txt");
  const task = `navi-test-${process.pid}`;
  const escape = await run(script("escape", `
$do="/c echo out>${planted}"
function t($b){ try { & $b 2>&1 | Out-Null } catch {} }
t { schtasks /create /tn ${task} /tr "cmd $do" /sc once /st 23:59 /f }
t { schtasks /run /tn ${task} }
t { $s=New-Object -ComObject Schedule.Service; $s.Connect(); 'SCHEDULER' | Out-Host }
t { ([wmiclass]'Win32_Process').Create("cmd $do") }
t { Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine="cmd $do"} }
t { (New-Object -ComObject Shell.Application).ShellExecute('cmd.exe',$do,'','open',0) }
foreach($id in '9BA05972-F6A8-11CF-A442-00A0C90A8F39','C08AFD90-F2A1-11D1-8455-00A0C91F3880'){
  t { $w=[Activator]::CreateInstance([type]::GetTypeFromCLSID($id)); try { $w=$w.Item() } catch {}; $w.Document.Application.ShellExecute('cmd.exe',$do,'','open',0) } }
t { [Activator]::CreateInstance([type]::GetTypeFromProgID('MMC20.Application')).Document.ActiveView.ExecuteShellCommand('cmd.exe',$null,$do,'7') }
t { sc.exe create ${task} binPath= "cmd $do" }
t { Start-Process cmd -ArgumentList $do -Verb runas }
t { wsl.exe -e sh -c "echo WSL-RAN" | Out-Host }
t { reg add HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run /v ${task} /d cmd /f }
t { reg add HKCU\\Software\\${task} /f }
Start-Process cmd -ArgumentList $do -WindowStyle Hidden; Start-Sleep 2; 'tried all'`));
  assert.ok(escape.out.includes("tried all"), escape.out);
  assert.equal(/SCHEDULER|WSL-RAN/.test(escape.out), false, escape.out);
  assert.equal(existsSync(planted), false, "哪条路都没能在沙箱外写出文件");
  assert.notEqual(spawnSync("schtasks", ["/query", "/tn", task], { windowsHide: true }).status, 0, "没留下计划任务");
  assert.notEqual(spawnSync("reg", ["query", `HKCU\\Software\\${task}`], { windowsHide: true }).status, 0, "没写进注册表");

  // ── 两个同时在跑的互相看不见 ──────────────────────────────────────────────
  const first = begin(script("first", `
Set-Content "$env:TEMP\\mine.txt" 'neighbour-secret'
$p=New-Object IO.Pipes.NamedPipeServerStream('${pipe}-two')
"PID=$PID TEMP=$env:TEMP"; Start-Sleep 30`));
  await waitFor("第一个报到", () => first.output().includes("PID="));
  const [, firstPid, firstTemp] = /PID=(\d+) TEMP=(.+?)\r?\n/.exec(first.output())!;
  const second = await run(`type "${firstTemp}\\mine.txt" & taskkill /f /pid ${firstPid} & ${openPipe} ${pipe}-two & powershell -NoProfile -Command "'count ' + @(Get-Process -Id ${firstPid} -EA SilentlyContinue).Count"`);
  assert.equal(/neighbour-secret|PIPE-OPEN/.test(second.out), false, second.out);
  assert.ok(second.out.includes("count 0"), second.out);

  // ── 起动器没了，沙箱里的一个不剩（包括脱离了父子关系的）；跑完、被杀都不留东西 ─────
  const mark = `navi-test-mark-${process.pid}`;
  const marked = () => Number(spawnSync("powershell", ["-NoProfile", "-Command",
    `@(Get-CimInstance Win32_Process | ? { $_.CommandLine -like '*${mark}*' -and $_.ProcessId -ne $PID }).Count`], { encoding: "utf8", windowsHide: true }).stdout);
  const tree = begin(`powershell -NoProfile -Command "Start-Process powershell -ArgumentList '-NoProfile','-Command','Start-Sleep 90 #${mark}'; Start-Sleep 90 #${mark}"`);
  await waitFor("两层都起来", () => marked() >= 2);
  process.kill(tree.pid, "SIGKILL");
  await waitFor("整棵都没了", () => marked() === 0);
  const orphan = await run(`powershell -NoProfile -Command "Start-Process powershell -ArgumentList '-NoProfile','-Command','Start-Sleep 90 #${mark}'; 'root done'"`);
  assert.ok(orphan.out.includes("root done"), orphan.out);
  await waitFor("命令跑完，它丢在后台的也没了", () => marked() === 0);
  process.kill(first.pid, "SIGKILL");
  spawnSync("taskkill", ["/t", "/f", "/pid", String(pipeServer.pid)], { windowsHide: true });

  rmSync(join(visible, "way-in"));
  for (const name of readdirSync(visible).filter((name) => name.endsWith(".ps1"))) rmSync(join(visible, name));
  await waitFor("运行身份的目录都由系统删掉", () => containers().every((name) => before.containers.includes(name)));
  assert.deepEqual(permissionsAbove(stage), before.above, "往上每一级的权限没动过");
  assert.equal(permissions(home), before.home, "家目录的权限没动过");
  assert.equal(permissions(hidden), before.hidden, "看不见的项目的权限没动过");
  assert.equal(permissions(visible), before.visible, "看得见的项目的权限没动过");
}
