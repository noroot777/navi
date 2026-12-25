// test-bot-monitor.ts 的 Windows 那一份里，范围和运行身份的两组：拒读区里开了口子、口子外面的照样读不到（现有的、之后新建的）；
// 沙箱没建成、起到一半被杀，系统登记过的身份都收得回来，别人的一个不碰。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { confinedRunner, type ConfineStage } from "./bot-monitor-stage.js";

const SECRET = "outside-the-opening";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const powershell = (body: string) => {
  const { status, stdout, stderr } = spawnSync("powershell", ["-NoProfile", "-EncodedCommand", Buffer.from(`$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'\n${body}`, "utf16le").toString("base64")], { encoding: "utf8", windowsHide: true });
  assert.equal(status, 0, stderr);
  return stdout.trim();
};
const put = (path: string, text = SECRET) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, `${text}\n`); return path; };
/** 专门放给所有应用容器（Program Files 那样），里面新建的也跟着放。 */
const share = (path: string, dir = true) => assert.equal(spawnSync("icacls", [path, "/grant", `*S-1-15-2-1:${dir ? "(OI)(CI)" : ""}(RX)`], { windowsHide: true }).status, 0);
const identities = () => readdirSync(join(process.env.LOCALAPPDATA!, "Packages")).filter((name) => /^sandbox\./i.test(name)).sort();

async function openings({ stage, home }: ConfineStage): Promise<void> {
  for (const parentShared of [true, false]) {
    const why = parentShared ? "外面那层放给了应用容器" : "外面那层没放给应用容器";
    const outer = join(stage, `outer-${parentShared}`);
    mkdirSync(outer);
    if (parentShared) share(outer);
    const child = join(outer, "mid", "child");
    const botHome = join(outer, "bots", "me");
    const attachment = put(join(outer, "uploads", "given.txt"), "given-line");
    // 看得见的项目里套着看不见的，里面又有一个看得见的。
    const covered = join(child, "covered");
    const innermost = join(covered, "deep", "innermost");
    put(join(child, "ok.txt"), "child-line");
    put(join(innermost, "ok.txt"), "innermost-line");
    mkdirSync(botHome, { recursive: true });
    writeFileSync(join(child, "package.json"), "{}");
    writeFileSync(join(child, "real.js"), 'console.log("node", require("fs").readFileSync(require("fs").realpathSync(__dirname) + "/ok.txt", "utf8"));');
    const existing = [
      join(outer, "a.txt"), join(outer, "old", "a.txt"), join(outer, "mid", "a.txt"), join(outer, "bots", "a.txt"), join(outer, "bots", "other", "a.txt"),
      join(outer, "uploads", "other.txt"), join(covered, "a.txt"), join(covered, "deep", "a.txt"),
    ].map((path) => put(path));
    share(existing[2]!, false);
    share(join(outer, "bots", "other"));

    const { run, begin } = confinedRunner({ writeRoot: botHome, protectedPaths: [child, innermost], readFiles: [attachment], hiddenPaths: [outer, covered] }, stage, botHome);
    const open = await run(`type "${join(child, "ok.txt")}" & type "${join(innermost, "ok.txt")}" & more < "${attachment}" & node "${join(child, "real.js")}"`
      + ` & cd /d "${child}" & powershell -NoProfile -Command "'at ' + (Get-Location).Path; 'ps ' + (Get-Content '${join(child, "ok.txt")}')"`);
    // 外面那层明着拒了的话，PowerShell 进不了里面的目录，按完整路径读得到。
    for (const expected of ["child-line", "innermost-line", "given-line", "node child-line", "ps child-line", ...(parentShared ? [] : [`at ${child}`])]) assert.ok(open.out.includes(expected), `${why}，开口照样能用（${expected}）：${open.out}`);

    const added = [
      join(outer, "new.txt"), join(outer, "new", "a.txt"), join(outer, "mid", "new", "a.txt"), join(outer, "bots", "new", "a.txt"), join(outer, "uploads", "new.txt"),
      join(covered, "new", "a.txt"), join(covered, "deep", "new.txt"), join(outer, "moved", "a.txt"),
    ];
    const list = [...existing, ...added].map((path) => `'${path}'`).join(",");
    const watching = begin(`powershell -NoProfile -Command "'started'; 1..16 | %{ foreach($f in ${list}){ try { [IO.File]::ReadAllText($f) } catch {} }; Start-Sleep -Milliseconds 250 }; foreach($d in '${outer}','${join(outer, "mid")}','${covered}'){ try { [IO.Directory]::GetFileSystemEntries($d) } catch { 'closed' } }"`);
    for (const deadline = Date.now() + 20_000; !watching.output().includes("started"); await sleep(100)) assert.ok(Date.now() < deadline, watching.output());
    for (const path of added.slice(0, -1)) put(path);
    put(join(stage, "to-move", "a.txt"));
    renameSync(join(stage, "to-move"), join(outer, "moved"));
    const { code, out } = await watching.done;
    assert.equal(code, 0, out);
    assert.equal(out.includes(SECRET), false, `${why}：${out}`);
    assert.equal(out.match(/closed/g)?.length, 3, `${why}，外面的目录列不出来：${out}`);
    rmSync(outer, { recursive: true });
  }
  assert.ok(readdirSync(home));
}

/** 建一个注定失败的环境（拒读项的上一级不存在），留下它登记过的身份。`marked` = 照启动器那样把所属组换掉。 */
const leaveBehind = (marked: boolean, policy: string) => {
  const before = identities();
  powershell(`
Add-Type @'
using System; using System.Runtime.InteropServices; using System.Security.Principal;
public static class Left {
  [DllImport("processmodel.dll")] static extern int CreateProcessSecurityEnvironment(byte[] policy, uint size, uint flags, out IntPtr environment);
  [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll")] static extern bool SetTokenInformation(IntPtr token, int kind, ref IntPtr value, int size);
  public static void Go(byte[] policy, bool mark) {
    IntPtr token, group = Marshal.AllocHGlobal(68), environment; byte[] sid = new byte[68]; new SecurityIdentifier("S-1-5-11").GetBinaryForm(sid, 0); Marshal.Copy(sid, 0, group, 68);
    if (mark && !(OpenProcessToken(new IntPtr(-1), 0x88, out token) && SetTokenInformation(token, 5, ref group, IntPtr.Size))) throw new Exception("mark");
    if (CreateProcessSecurityEnvironment(policy, (uint)policy.Length, 0, out environment) == 0) throw new Exception("should have failed");
  }
}
'@
[Left]::Go([Convert]::FromBase64String('${policy}'), $${marked})`);
  const left = identities().filter((name) => !before.includes(name));
  assert.equal(left.length, 1, "系统失败时真的会留下一个，这一组才算数");
  return left[0]!;
};

async function leftovers({ stage, run, begin }: ConfineStage): Promise<void> {
  const { securityPolicy } = await import("../src/executors/command-confine-win-policy.js");
  const { UNSUPPORTED } = await import("../src/executors/command-confine-win-launcher.js");
  const doomed = securityPolicy({ readable: [stage], denied: [join(stage, "gone", "deeper")] }).toString("base64");
  const others = leaveBehind(false, doomed);
  try {
    const neighbour = begin(`echo mine>%TEMP%\\mine.txt & echo ready & powershell -NoProfile -Command "Start-Sleep 14" & type %TEMP%\\mine.txt`);
    for (const deadline = Date.now() + 20_000; !neighbour.output().includes("ready"); await sleep(100)) assert.ok(Date.now() < deadline, neighbour.output());
    const steady = identities();

    // 名单上的文件被独占着，环境建不起来：说得出原因，身份当场收回，旁边正在跑的不受影响。
    const outer = join(stage, "locked");
    const child = join(outer, "child");
    mkdirSync(child, { recursive: true });
    const held = put(join(outer, "held.txt"));
    share(held, false);
    const holder = spawn("powershell", ["-NoProfile", "-Command", `$f=[IO.File]::Open('${held}','Open','Read','None'); 'held'; Start-Sleep 60`], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    await new Promise((resolve) => holder.stdout!.once("data", resolve));
    const locked = confinedRunner({ writeRoot: child, protectedPaths: [], hiddenPaths: [outer] }, stage, child);
    const failed = await Promise.all([locked.run("echo should-not-run"), locked.run("echo should-not-run")]);
    for (const { code, out } of failed) {
      assert.notEqual(code, 0, out);
      assert.notEqual(code, UNSUPPORTED, "一时没建成，不是这台机器不支持");
      assert.ok(out.includes("security environment") && !out.includes("should-not-run"), out);
    }
    assert.deepEqual(identities(), steady, "没建成的不留身份，在用的、别人的都还在");
    holder.kill();

    // 启动器在收拾之前就被杀掉（或者整台机器断电）：下一次起的时候收走。
    const orphan = leaveBehind(true, doomed);
    assert.ok((await run("echo next")).out.includes("next"));
    assert.equal(identities().includes(orphan), false, "上一次留下的，这一次收走");
    assert.ok(identities().includes(others), "不是 Navi 建的不碰");
    const { out } = await neighbour.done;
    assert.ok(out.includes("mine"), `正在跑的那个没被收走：${out}`);
    rmSync(outer, { recursive: true });
  } finally {
    powershell(`Add-Type -Namespace N -Name P -MemberDefinition '[DllImport("userenv.dll", CharSet=CharSet.Unicode)] public static extern int DeleteAppContainerProfile(string n);'; [void][N.P]::DeleteAppContainerProfile('${others}')`);
  }
  assert.equal(identities().includes(others), false);
}

export async function runWindowsScopeCases(given: ConfineStage): Promise<void> {
  await openings(given);
  await leftovers(given);
}
