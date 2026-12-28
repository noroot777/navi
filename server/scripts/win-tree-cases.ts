// 原生 Windows 上「整棵收干净」的四类用例,由 test-kill-lineage.ts 的 ④ 调用。
//
// ① **中间那一层盯着父亲,父亲一退它跟着退**。它一退,底下那个的父号就断了 —— 收的时候得在动手之前
//    就把整棵找全。用 node 摆不出来:它发现父亲没了要等一次轮询,快不过我们;所以现编一个小程序直接等句柄。
// ② **PowerShell 用不了**(报错退出、卡住不动):自己起的那种仍要连后代一起停掉;
// ③ **PowerShell 断在中间**(根已经结束、底下的还没动、没有答复):停止不许当成收完了;
// ④ **停止撞上根自己退出**:中间层跟着退,最底下那个再也找不回来 —— 同样不许当成收完了。
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupAfterRun, killChild } from "../src/executors/kill.js";
import { killByPid } from "../src/executors/kill-by-pid.js";
import { registerRootLife, runStartedAt } from "../src/executors/root-life.js";
import { isPidAlive } from "../src/platform.js";
import { processGenerationsAsync } from "../src/process-generation.js";
import { killTreeOfGeneration } from "../src/process-kill-win.js";

const SOURCE = `
using System; using System.Diagnostics; using System.IO; using System.Threading; using System.Runtime.InteropServices;
class Family {
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  static int Start(string args) {
    var exe = System.Reflection.Assembly.GetExecutingAssembly().Location;
    using (var p = Process.Start(new ProcessStartInfo(exe, args) { UseShellExecute = false, CreateNoWindow = true })) return p.Id;
  }
  static int Main(string[] a) {
    string shell = Environment.GetEnvironmentVariable("NAVI_TEST_SHELL");
    if (shell == "hang") Thread.Sleep(4500);
    if (shell == "after") {
      var cut = System.Text.RegularExpressions.Regex.Match(Console.In.ReadToEnd(), @"\\]::KillTree\\((\\d+),");
      if (cut.Success) { try { Process.GetProcessById(int.Parse(cut.Groups[1].Value)).Kill(); } catch {} Thread.Sleep(350); }
    }
    if (shell != null) return 1;
    if (a[0] == "hold") {
      IntPtr kept = OpenProcess(0x101000, false, uint.Parse(a[2]));
      File.WriteAllText(Path.Combine(a[1], "held"), "" + kept);
      Thread.Sleep(Timeout.Infinite);
    }
    if (a[0] == "root") { File.WriteAllText(Path.Combine(a[1], "middle"), "" + Start("middle \\"" + a[1] + "\\" " + Process.GetCurrentProcess().Id)); }
    if (a[0] == "middle") {
      Process.GetCurrentProcess().PriorityClass = ProcessPriorityClass.High;
      IntPtr parent = OpenProcess(0x100000, false, uint.Parse(a[2]));
      File.WriteAllText(Path.Combine(a[1], "leaf"), "" + Start("leaf"));
      File.WriteAllText(Path.Combine(a[1], "ready"), "");
      WaitForSingleObject(parent, 0xffffffff);
      return 0;
    }
    if (a[0] == "root") { while (!File.Exists(Path.Combine(a[1], "exit"))) Thread.Sleep(5); return 0; }
    Thread.Sleep(Timeout.Infinite);
    return 0;
  }
}`;

type Tools = {
  home: string;
  spawned: number[];
  check(name: string, fn: () => Promise<void>): Promise<void>;
  awaitGone(pid: number, what: string): Promise<void>;
};

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function winTreeCases({ home, spawned, check, awaitGone }: Tools): Promise<void> {
  const exe = join(home, "family.exe");
  execFileSync("powershell.exe", ["-NoProfile", "-Command",
    "Add-Type -TypeDefinition ([Console]::In.ReadToEnd()) -OutputType ConsoleApplication -OutputAssembly $env:NAVI_TEST_EXE"],
  { input: SOURCE, env: { ...process.env, NAVI_TEST_EXE: exe }, windowsHide: true });

  const dirs = new Map<number, string>();
  const family = async (): Promise<number[]> => {
    const dir = mkdtempSync(join(home, "family-"));
    const root = spawn(exe, ["root", dir], { stdio: "ignore" });
    for (let i = 0; i < 400 && !(existsSync(join(dir, "ready")) && existsSync(join(dir, "middle"))); i += 1) await wait(25);
    await wait(100);
    const pids = [root.pid!, ...["middle", "leaf"].map((one) => Number(readFileSync(join(dir, one), "utf8")))];
    spawned.push(...pids);
    owned.set(root.pid!, root);
    dirs.set(root.pid!, dir);
    return pids;
  };
  const owned = new Map<number, ReturnType<typeof spawn>>();

  await check("中间那层跟着父亲一起退:三代照样全收掉", async () => {
    for (const how of ["tree", "tree", "tree", "stop", "pid"] as const) {
      const pids = await family();
      const gen = (await processGenerationsAsync([pids[0]!])).get(pids[0]!)!;
      if (how === "tree") assert.equal(await killTreeOfGeneration({ pid: pids[0]!, gen }), "hit");
      else if (how === "stop") killChild(owned.get(pids[0]!)!);
      else killByPid(pids[0]!, gen.slice(2));
      for (const [i, pid] of pids.entries()) await awaitGone(pid, `${how}:第 ${i + 1} 代`);
    }
  });

  const fake = join(home, "fake-shell");
  mkdirSync(fake);
  for (const name of ["pwsh.exe", "powershell.exe"]) copyFileSync(exe, join(fake, name));
  const path = process.env.PATH;

  await check("PowerShell 断在中间:两个停止入口都把没确认的那棵记着", async () => {
    for (const how of ["stop", "pid"] as const) {
      const [root, middle, leaf] = await family() as [number, number, number];
      const child = owned.get(root)!;
      registerRootLife(child, Date.now());
      const startedAt = (await runStartedAt(root))!;
      process.env.PATH = `${fake};${path}`;
      process.env.NAVI_TEST_SHELL = "after";
      try {
        if (how === "stop") killChild(child);
        else killByPid(root, startedAt, { child });
        await awaitGone(root, `${how}:根`);
        await awaitGone(middle, `${how}:中间层`);
        await wait(500);
      } finally {
        process.env.PATH = path;
        delete process.env.NAVI_TEST_SHELL;
      }
      assert.equal(isPidAlive(leaf), true, "夹具没摆成:底下那个应该还在");
      const result = await cleanupAfterRun(child);
      assert.notEqual(result.kind, "empty", `${how}:后代还在,清理却答收干净了`);
      assert.match(JSON.stringify(result), /没有确认全部结束/, how);
      process.kill(leaf, "SIGKILL");
    }
  });

  await check("停止撞上根自己退出(它的句柄有没有别人占着都一样):欠着,不答收干净", async () => {
    for (const how of ["stop", "stop-held", "pid", "pid-held"] as const) {
      const [root, middle, leaf] = await family() as [number, number, number];
      const child = owned.get(root)!;
      const dir = dirs.get(root)!;
      registerRootLife(child, Date.now());
      const startedAt = (await runStartedAt(root))!;
      if (how.endsWith("held")) {
        spawned.push(spawn(exe, ["hold", dir, String(root)], { stdio: "ignore" }).pid!);
        for (let i = 0; i < 400 && !existsSync(join(dir, "held")); i += 1) await wait(25);
      }
      if (how.startsWith("stop")) killChild(child);
      else killByPid(root, startedAt, { child });
      writeFileSync(join(dir, "exit"), "");
      await awaitGone(root, `${how}:根`);
      await awaitGone(middle, `${how}:中间层`);
      const result = await cleanupAfterRun(child);
      assert.equal(isPidAlive(leaf), true, "夹具没摆成:底下那个应该还在");
      assert.match(JSON.stringify(result), /没有确认全部结束/, `${how}:${JSON.stringify(result)}`);
      process.kill(leaf, "SIGKILL");
    }
  });

  await check("PowerShell 报错或卡住:自己起的那个仍然连后代一起停得掉", async () => {
    for (const how of ["fail", "hang"]) {
      const pids = await family();
      process.env.PATH = `${fake};${path}`;
      process.env.NAVI_TEST_SHELL = how;
      try {
        killChild(owned.get(pids[0]!)!);
        for (const [i, pid] of pids.entries()) await awaitGone(pid, `${how}:第 ${i + 1} 代`);
      } finally {
        process.env.PATH = path;
        delete process.env.NAVI_TEST_SHELL;
      }
      assert.deepEqual(pids.filter(isPidAlive), []);
    }
    // 卡住的那几个假 PowerShell 要自己退掉,目录才删得动。
    for (let i = 0; existsSync(fake) && i < 100; i += 1) {
      try { rmSync(fake, { recursive: true }); } catch { await wait(100); }
    }
  });
}
