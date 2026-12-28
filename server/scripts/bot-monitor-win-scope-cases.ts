// test-bot-monitor.ts 的 Windows 那一份里，范围、网络路径和运行身份的几组：拒读区里开了口子、口子外面的照样读不到（现有的、之后新建的、
// 跑到一半才放给所有应用容器的）；沙箱没建成、起到一半被杀、目录被占着，系统登记过的身份都收得回来，别的程序建的一个不碰。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { commandSandboxAsks, confinedShellLaunch } from "../src/executors/command-confine.js";
import { LAUNCHER, UNSUPPORTED } from "../src/executors/command-confine-win-launcher.js";
import { securityPolicy, windowsCwdProblem, windowsUnreadable } from "../src/executors/command-confine-win-policy.js";
import { withDiskSurvey } from "../src/executors/write-confine.js";
import { confinedRunner, NODE_FLAGS, surveyed, type ConfineStage } from "./bot-monitor-stage.js";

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
    writeFileSync(join(child, "real.js"), 'console.log("node", require("fs").readFileSync(require("fs").realpathSync.native(__dirname) + "/ok.txt", "utf8"));');
    writeFileSync(join(botHome, "wait.mjs"), `import { readFileSync } from "node:fs"; console.log("own script", readFileSync(${JSON.stringify(join(child, "ok.txt"))}, "utf8"));`);
    const existing = [
      join(outer, "a.txt"), join(outer, "old", "a.txt"), join(outer, "mid", "a.txt"), join(outer, "bots", "a.txt"), join(outer, "bots", "other", "a.txt"),
      join(outer, "uploads", "other.txt"), join(covered, "a.txt"), join(covered, "deep", "a.txt"),
    ].map((path) => put(path));
    share(existing[2]!, false);
    share(join(outer, "bots", "other"));

    const { run, begin } = confinedRunner(await surveyed({ writeRoot: botHome, protectedPaths: [child, innermost], readFiles: [attachment], hiddenPaths: [outer, covered] }), stage, botHome);
    const open = await run(`type "${join(child, "ok.txt")}" & type "${join(innermost, "ok.txt")}" & more < "${attachment}" & node ${NODE_FLAGS} "${join(child, "real.js")}"`
      + ` & cd /d "${botHome}" & node ${NODE_FLAGS} wait.mjs & powershell -NoProfile -Command "'ps ' + (Get-Content '${join(child, "ok.txt")}')"`);
    for (const expected of ["child-line", "innermost-line", "given-line", "node child-line", "own script child-line", "ps child-line"]) assert.ok(open.out.includes(expected), `${why}，开口照样能用（${expected}）：${open.out}`);

    const added = [
      join(outer, "new.txt"), join(outer, "new", "a.txt"), join(outer, "mid", "new", "a.txt"), join(outer, "bots", "new", "a.txt"), join(outer, "uploads", "new.txt"),
      join(covered, "new", "a.txt"), join(covered, "deep", "new.txt"), join(outer, "moved", "a.txt"),
    ];
    const list = [...existing, ...added].map((path) => `'${path}'`).join(",");
    const watching = begin(`powershell -NoProfile -Command "'started'; 1..24 | %{ foreach($f in ${list}){ try { [IO.File]::ReadAllText($f) } catch {} }; Start-Sleep -Milliseconds 250 }; foreach($d in '${outer}','${join(outer, "mid")}','${covered}'){ try { [IO.Directory]::GetFileSystemEntries($d) } catch { 'closed' } }"`);
    for (const deadline = Date.now() + 20_000; !watching.output().includes("started"); await sleep(100)) assert.ok(Date.now() < deadline, watching.output());
    for (const path of added.slice(0, -1)) put(path);
    put(join(stage, "to-move", "a.txt"));
    share(join(stage, "to-move"));
    renameSync(join(stage, "to-move"), join(outer, "moved"));
    // 跑到一半才放开的：原来就有的文件、目录，刚建的，最后连整个外层一起。
    for (const path of [existing[0]!, added[0]!]) share(path, false);
    for (const path of [join(outer, "old"), join(outer, "new"), join(covered, "deep"), outer]) share(path);
    const { code, out } = await watching.done;
    assert.equal(code, 0, out);
    assert.equal(out.includes(SECRET), false, `${why}：${out}`);
    assert.equal(out.match(/closed/g)?.length, 3, `${why}，外面的目录列不出来：${out}`);
    rmSync(outer, { recursive: true });
  }

  // 开口已经不在了，里面那个看不见的照拒；看不见的在没接上的盘里，挡不住它中途接上来，不许挂。
  const gone = join(stage, "gone");
  const late = confinedRunner(await surveyed({ writeRoot: home, protectedPaths: [gone], hiddenPaths: [join(gone, "hidden", "deep")] }), stage, home)
    .begin(`powershell -NoProfile -Command "'started'; Start-Sleep 4; Get-Content '${join(gone, "hidden", "deep", "a.txt")}'"`);
  for (const deadline = Date.now() + 20_000; !late.output().includes("started"); await sleep(100)) assert.ok(Date.now() < deadline, late.output());
  put(join(gone, "hidden", "deep", "a.txt"));
  share(gone);
  assert.equal((await late.done).out.includes(SECRET), false);
  rmSync(gone, { recursive: true });
  const missing = [..."EFGHIJKLMNOPQRSTUVWXYZ"].find((letter) => !existsSync(`${letter}:\\`))!;
  const unplugged = await surveyed({ writeRoot: home, protectedPaths: [], hiddenPaths: [`${missing}:\\work\\hidden`] });
  assert.throws(() => confinedShellLaunch("echo x", unplugged, "x"), new RegExp(`${missing}:.*没接上`));
}

/** 可见项目在连不上的主机上、登记的是共享路径：别的照常，主线程一次都不等它；共享写法登记的隐藏目录也拒得住。 */
async function network({ stage, home, visible, hidden, inner }: ConfineStage): Promise<void> {
  const share = (path: string) => `\\\\localhost\\${path[0]}$${path.slice(2)}`;
  // 192.0.2.x 是留给文档用的地址，没有主机：同步碰一次要等 21 秒。
  const dead = ["\\\\192.0.2.71\\s\\x", "\\\\192.0.2.72\\s\\y"];
  let [last, worst] = [performance.now(), 0];
  const ticking = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last); last = now; }, 10);
  const own = join(stage, "own");
  put(join(own, "notes.txt"), "own-line");
  const confine = await withDiskSurvey({ writeRoot: home, protectedPaths: [visible, dead[0]!, share(own)], hiddenPaths: [share(inner), hidden] }, "win32", [...commandSandboxAsks(), dead[1]!]);
  assert.match(windowsCwdProblem(confine, dead[1]!)!, /连不上/);
  const { begin } = confinedRunner(confine, stage, home);
  const running = begin([join(visible, "notes.txt"), join(inner, "notes.txt"), share(join(inner, "notes.txt")), join(hidden, "notes.txt"), share(join(own, "notes.txt"))].map((path) => `type "${path}"`).join(" & "));
  await sleep(50);
  clearInterval(ticking);
  assert.ok(worst < 2_000, `主线程停了 ${Math.round(worst)} 毫秒`);
  const { out } = await running.done;
  assert.ok(out.includes("visible-secret"), out);
  assert.equal(/hidden-secret|own-line/.test(out), false, out);
  assert.deepEqual(windowsUnreadable(confine).map(({ path }) => path), [dead[0]!, share(own)].map((path) => path.replace(/\\/g, "/")));
  rmSync(own, { recursive: true });
}

/** 接在启动器后面：测试直接调它里面的那几步。 */
const OWN = 'static object Own(string name, params object[] given) { return typeof(NaviConfine).GetMethod(name, System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static).Invoke(null, given); }';

/**
 * 建 `count` 个注定失败的环境（拒读项的上一级不存在），留下它们登记过的身份。`kind`：
 *  · crash = 用启动器自己那几步，领了记号、记了账、建到一半就被杀；
 *  · 其余是别的程序建的：plain = 平常的；group = 所属组换成人人都有的那个；session = 也用自己会话的 SID，只是不在账上。
 */
const leaveBehind = (kind: "crash" | "plain" | "group" | "session", count: number, policy: string, stage: string) => {
  const before = identities();
  const source = put(join(stage, "left.cs"), `${LAUNCHER}
public static class Left {
  [DllImport("processmodel.dll")] static extern int CreateProcessSecurityEnvironment(byte[] policy, uint size, uint flags, out IntPtr environment);
  [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll")] static extern bool SetTokenInformation(IntPtr token, int kind, ref IntPtr value, int size);
  ${OWN}
  public static void Go(byte[] policy, string kind, int count) {
    IntPtr token, group = Marshal.AllocHGlobal(68), environment;
    if (kind == "crash" || kind == "session") {
      object[] mark = new object[1]; object session = Own("Session", mark);
      if (kind == "crash") {
        RegistryKey book = Registry.CurrentUser.CreateSubKey(@"Software\\Navi\\Sandboxes");
        Own("Record", book, Guid.NewGuid().ToString("N"), Own("Epoch", book), mark[0], new List<string>());
      }
      for (int i = 0; i < count; i++) try { Own("Create", policy, session); } catch (System.Reflection.TargetInvocationException) { }
      if (kind == "crash") System.Diagnostics.Process.GetCurrentProcess().Kill();
      return;
    }
    byte[] sid = new byte[68]; new SecurityIdentifier("S-1-5-11").GetBinaryForm(sid, 0); Marshal.Copy(sid, 0, group, 68);
    if (kind == "group" && !(OpenProcessToken(new IntPtr(-1), 0x88, out token) && SetTokenInformation(token, 5, ref group, IntPtr.Size))) throw new Exception("group");
    for (int i = 0; i < count; i++) CreateProcessSecurityEnvironment(policy, (uint)policy.Length, 0, out environment);
  }
}`);
  const body = `Add-Type -TypeDefinition ([IO.File]::ReadAllText('${source}'))\n[Left]::Go([Convert]::FromBase64String('${policy}'), '${kind}', ${count})`;
  if (kind === "crash") assert.throws(() => powershell(body));
  else powershell(body);
  const left = identities().filter((name) => !before.includes(name));
  assert.equal(left.length, count, "系统失败时真的会留下，这一组才算数");
  return left;
};

const BOOK = "HKCU:\\Software\\Navi\\Sandboxes";
const booked = () => powershell(`if (Test-Path ${BOOK}) { (Get-Item ${BOOK}).GetValueNames() -join ' ' }`);
const remove = (names: string[]) => powershell(`Add-Type -Namespace N -Name P -MemberDefinition '[DllImport("userenv.dll", CharSet=CharSet.Unicode)] public static extern int DeleteAppContainerProfile(string n);'
${names.map((name) => `[void][N.P]::DeleteAppContainerProfile('${name}')`).join("\n")}`);
const until = async (ready: () => boolean, why: () => string, seconds = 20) => {
  for (const deadline = Date.now() + seconds * 1000; !ready(); await sleep(100)) assert.ok(Date.now() < deadline, why());
};

async function leftovers({ stage, home, run, begin }: ConfineStage): Promise<void> {
  const doomed = securityPolicy({ readable: [stage], denied: [join(stage, "gone", "deeper")] }).toString("base64");
  const others = [...leaveBehind("plain", 1, doomed, stage), ...leaveBehind("group", 1, doomed, stage), ...leaveBehind("session", 1, doomed, stage)];
  try {
    const neighbour = begin(`echo mine>%TEMP%\\mine.txt & echo ready & powershell -NoProfile -Command "Start-Sleep 60" & type %TEMP%\\mine.txt`);
    await until(() => neighbour.output().includes("ready"), neighbour.output);
    const steady = identities();

    // 范围算完、环境还没建，名单上的目录没了：说得出原因，身份当场收回，在跑的、别人的都还在。
    const nothing = await surveyed({ writeRoot: home, protectedPaths: [], hiddenPaths: [] });
    const fail = () => {
      const { file, args, env, input } = confinedShellLaunch("echo should-not-run", nothing, "x");
      const job = { ...JSON.parse(Buffer.from(input!, "base64").toString("utf8")), policy: doomed };
      return spawnSync(file, args, { cwd: home, env: { ...process.env, ...env }, input: `${Buffer.from(JSON.stringify(job)).toString("base64")}\n`, encoding: "utf8", windowsHide: true });
    };
    for (const { status, stdout, stderr } of [fail(), fail()]) {
      assert.notEqual(status, 0, stderr);
      assert.notEqual(status, UNSUPPORTED, "一时没建成，不是这台机器不支持");
      assert.ok(stderr.includes("security environment") && !stdout.includes("should-not-run"), stderr + stdout);
    }
    assert.deepEqual(identities(), steady, "没建成的不留身份，在用的、别人的都还在");

    // 记了账、还没建就没了，紧接着别的程序建了一个：不是 Navi 建的，不碰。
    leaveBehind("crash", 0, doomed, stage);
    others.push(...leaveBehind("group", 1, doomed, stage));
    assert.ok((await run("echo next")).out.includes("next"));
    assert.deepEqual(identities(), [...steady, others.at(-1)!].sort());

    // 建到一半没了：留下几个都认得出来，夹在中间的别人的不碰。
    const mine = [...leaveBehind("crash", 2, doomed, stage)];
    others.push(...leaveBehind("session", 1, doomed, stage));
    mine.push(...leaveBehind("crash", 1, doomed, stage));
    assert.ok((await run("echo next")).out.includes("next"));
    assert.deepEqual(identities().filter((name) => mine.includes(name)), [], "上一次留下的，这一次收走");
    for (const name of others) assert.ok(identities().includes(name), `别人的不碰：${name}`);

    // 电脑重启过（那个易失的项没了）：记号可能已经发给了别人。只有记号对得上的不碰，说出来，账也留着；账上有名字的照收。
    const restarted = () => powershell(`Remove-Item ${BOOK}\\epoch`);
    const records = () => booked().split(" ").filter((run) => run && !beforeRestart.includes(run));
    // 系统不许在易失的项里建普通的子项，拿这个认它确实是易失的（重启后系统自己抹掉）。
    assert.equal(powershell(`try { [void][Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\\Navi\\Sandboxes\\epoch', $true).CreateSubKey('x'); 'plain' } catch { 'volatile' }`), "volatile");
    const beforeRestart = booked().split(" ");
    const warn = console.warn;
    const warned: string[] = [];
    console.warn = (line: string) => { warned.push(line); };
    const [lost] = leaveBehind("crash", 1, doomed, stage);
    others.push(lost!);
    const [record, ...more] = records();
    assert.ok(record && !more.length, booked());
    restarted();
    assert.ok((await run("echo next")).out.includes("next"));
    assert.ok(identities().includes(lost!), "说不清是谁的，不碰");
    await until(() => warned.some((line) => line.includes(lost!)), () => `说不清是谁的进日志：${warned}`, 40);
    assert.deepEqual(records(), [record], "责任留在账上，后来的运行不盖掉它");
    powershell(`Set-ItemProperty ${BOOK} ${record} -Type MultiString -Value (@((Get-Item ${BOOK}).GetValue('${record}')) + '${lost}')`);
    restarted();
    assert.ok((await run("echo next")).out.includes("next"));
    assert.equal(identities().includes(lost!), false, "账上有名字的，重启过也收得走");
    assert.deepEqual(records(), []);

    // 查不出来的算还在：目录和它外面那层都不让看（换成台子里的一个，不动用户真的那个），账不能销。
    const closed = join(stage, "closed");
    mkdirSync(join(closed, "sandbox.unseen"), { recursive: true });
    const elsewhere = LAUNCHER.replace('@"AppData\\Local\\Packages"', () => `@"${closed}"`);
    assert.notEqual(elsewhere, LAUNCHER);
    const unseen = put(join(stage, "unseen.cs"), `${elsewhere}
public static class Unseen {
  ${OWN}
  public static string Go(string name) {
    RegistryKey book = Registry.CurrentUser.CreateSubKey(@"Software\\Navi\\Unseen"); string epoch = (string)Own("Epoch", book); List<string> names = new List<string>();
    if (name != "") names.Add(name);
    Own("Record", book, "one", epoch, "S-1-5-5-0-1", names);
    return Own("Collect", book, "one", epoch) + " | kept=" + (book.GetValue("one") != null);
  }
}`);
    const collect = (name: string) => powershell(`Add-Type -TypeDefinition ([IO.File]::ReadAllText('${unseen}')); [Unseen]::Go('${name}'); Remove-Item HKCU:\\Software\\Navi\\Unseen -Recurse`);
    const deny = (path: string, how: string) => assert.equal(spawnSync("icacls", [path, ...how.split(" ")], { windowsHide: true }).status, 0);
    try {
      for (const path of [join(closed, "sandbox.unseen"), closed]) deny(path, "/deny *S-1-1-0:(RD,RA,REA,RC)");
      for (const name of ["sandbox.unseen", ""]) {
        const said = collect(name);
        assert.ok(said.includes("unreadable") && said.includes("kept=True"), `查不出来不销账（${name || "没记名字"}）：${said}`);
      }
    } finally {
      for (const path of [closed, join(closed, "sandbox.unseen")]) deny(path, "/remove:d *S-1-1-0");
    }
    rmSync(join(closed, "sandbox.unseen"), { recursive: true });
    for (const name of ["sandbox.unseen", ""]) assert.equal(collect(name), "| kept=False", "看得见、确实没有的才销");

    // 跑完时临时目录里有文件正被占着：系统只删得掉登记，目录还在。照样记得，平常挂的那种也说得出来，放开之后收走。
    const busy = begin(`echo x>%TEMP%\\held.txt & echo at=%TEMP%= & powershell -NoProfile -Command "Start-Sleep 8"`);
    await until(() => /at=.+=/.test(busy.output()), busy.output);
    const held = join(/at=(.+?)=/.exec(busy.output())![1]!, "held.txt");
    const stuck = /sandbox\.\{[^}]+\}/i.exec(held)![0];
    const holder = spawn("powershell", ["-NoProfile", "-Command", `$f=[IO.File]::Open('${held}','Open','Read','None'); 'holding'; [void][Console]::In.ReadLine()`], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
    try {
      let said = "";
      holder.stdout.on("data", (part) => { said += part; });
      await until(() => said.includes("holding"), () => said);
      await busy.done;
      assert.ok(identities().includes(stuck), "目录真的会剩下，这一段才算数");
      const { out } = await run("echo next");
      assert.ok(out.includes("next") && !out.includes(stuck), out);
      await until(() => warned.some((line) => line.includes(stuck)), () => `没收干净的进日志：${warned}`, 40);
      assert.ok(booked(), "没收干净的留在账上");
    } finally {
      holder.stdin.end("\n");
      await new Promise((resolve) => holder.once("exit", resolve));
    }
    assert.ok((await run("echo next")).out.includes("next"));
    assert.equal(identities().includes(stuck), false, "放开之后收走");
    console.warn = warn;

    const { out } = await neighbour.done;
    assert.ok(out.includes("mine"), `正在跑的那个没被收走：${out}`);
    assert.equal(booked(), "", "跑完账上是空的");
  } finally {
    remove(others);
  }
  assert.equal(identities().some((name) => others.includes(name)), false);
}

export async function runWindowsScopeCases(given: ConfineStage): Promise<void> {
  await openings(given);
  await network(given);
  await leftovers(given);
}
