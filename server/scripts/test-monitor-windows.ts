// Windows 上哨兵的起法（src/monitor-spawn-win.ts）：命令里起的控制台程序要有输出，停掉、退出码、放行闸、活过 Navi 都要成立。
//
// 前半段哪个平台都跑：起法的形状、中转自己的闸和退出码。后半段只在 Windows 上跑，经 `spawnMonitor` 真起每一种命令。
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOST = process.argv[2] === "host";
const root = HOST ? process.argv[3]! : mkdtempSync(join(tmpdir(), "navi-monitor-windows-"));
process.env.NAVI_DB = join(root, "test.db");
process.env.NAVI_RUNS_DIR = join(root, "runs");
const real = process.platform;
Object.defineProperty(process, "platform", { value: "win32" });
const { MONITOR_RELAY, windowsMonitorLaunch } = await import("../src/monitor-spawn-win.js");
Object.defineProperty(process, "platform", { value: real });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(what: string, ready: () => boolean, ms = 30_000) {
  for (const deadline = Date.now() + ms; !ready(); await sleep(50)) assert.ok(Date.now() < deadline, `等不到：${what}`);
}

// 扮一次 Navi：起一条哨兵，放行或不放行，然后自己没了。
if (HOST) {
  const { spawnMonitor } = await import("../src/monitor-spawn.js");
  const [, , , , log, release, command] = process.argv;
  const spawned = spawnMonitor({ command: command!, cwd: root, logPath: log! });
  assert.ok(!("error" in spawned));
  writeFileSync(`${log}.pid`, String(spawned.pid));
  if (release === "go") { spawned.release(); await sleep(1500); }
  process.exit(0);
}

const started: number[] = [];
try {
  launchShape();
  await relayGate();
  if (real === "win32") await onWindows();
  else console.log("   ~ 真起命令那一半只在 Windows 上跑");
} finally {
  for (const pid of started.filter(alive)) spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
}

function launchShape() {
  const log = "C:\\runs\\t\\monitor-x.log";
  const made = windowsMonitorLaunch('findstr "a b" x.txt && echo 好 & echo 100%', log);
  assert.ok(!("error" in made));
  assert.equal(made.file, process.execPath);
  assert.ok(made.input.endsWith("\n") && made.input.indexOf("\n") === made.input.length - 1, "放行的就是一整行");
  const job = JSON.parse(made.input);
  assert.equal(job.env.NAVI_COMMAND, 'findstr "a b" x.txt && echo 好 & echo 100%', "用户的命令一个字不变");
  assert.equal(job.verbatim, true);
  assert.ok(!made.args.join(" ").includes("findstr"), "命令不出现在中转的命令行里");

  const script = windowsMonitorLaunch('.\\a.ps1 -x "1 2"', log);
  assert.ok(!("error" in script));
  assert.match(JSON.parse(script.input).file, /powershell|pwsh/i, "ps1 照旧交给 PowerShell");

  for (const bad of [
    "timeout /t 5 >nul", "timeout 5", "timeout /t -1", "timeout /t 5 <con", "timeout /t:5 >nul 2>&1", "if not exist x (timeout.exe /T 10 /nobreak)", "a & timeout /nobreak /t 3",
    String.raw`"C:\Windows\System32\timeout.exe" /t 5`, "echo x&&@timeout /t %N%", 'if "a b"=="%X%" timeout /t 5', "if errorlevel 1 call timeout /t 5",
    "for /l %i in (0,0,1) do @(if exist done.txt (exit 0) else (timeout /t 5 >nul))", `for /f "tokens=1" %i in ('dir /b') do timeout /t 2 & echo %i`,
  ]) {
    const refused = windowsMonitorLaunch(bad, log);
    assert.ok("error" in refused && /ping -n/.test(refused.error), `要拒掉并给出换法：${bad}`);
  }
  // 只是提到这几个字、或者自己留了退路的，都不是在等键盘。
  for (const fine of [
    "findstr timeout x.log", 'bash -c "timeout 5 npm test"', `node -e "console.log('timeout /t 5')"`, 'findstr /C:"timeout /t 5" app.log',
    "echo timeout /t 5", "echo a ^& timeout /t 5", "echo (x) timeout /t 5", "rem x & timeout /t 5", "timeout 5 npm test", "timeout /?", "npm run timeout 5",
    "node --timeout /t 5", "timeout /t 5 >nul 2>nul || ping -n 6 127.0.0.1 >nul", "for %i in (timeout /t 5) do echo %i", "echo a\ntimeout /t 5",
  ]) assert.ok(!("error" in windowsMonitorLaunch(fine, log)), fine);
  const long = windowsMonitorLaunch("x".repeat(8_001), log);
  assert.ok("error" in long && /太长/.test(long.error), "cmd 装不下的不许起：它会什么都不跑还退 0");
  console.log("✓ 起法：命令原样、不上命令行；等键盘的和装不下的当场拒");
}

/** 直接起中转，喂它一段标准输入。 */
async function relay(input: string): Promise<{ code: number | null; out: string }> {
  const log = join(root, "relay.log");
  const fd = openSync(log, "w");
  const child = spawn(process.execPath, ["-e", MONITOR_RELAY], { stdio: ["pipe", fd, fd] });
  closeSync(fd);
  child.stdin!.end(input);
  const code = await new Promise<number | null>((resolve) => { child.on("exit", resolve); });
  return { code, out: readFileSync(log, "utf8") };
}

async function relayGate() {
  const mark = join(root, "ran");
  const job = JSON.stringify({ file: process.execPath, args: ["-e", `require("fs").writeFileSync(${JSON.stringify(mark)},"");console.log(process.env.HI);process.exit(5)`], env: { HI: "你好" }, verbatim: false });
  assert.equal((await relay("")).code, 97, "一个字没读到就断了 = 没放行");
  assert.equal((await relay(job)).code, 97, "只读到半行也不算放行");
  assert.equal(existsSync(mark), false, "没放行的命令一个字都不许跑");
  assert.deepEqual(await relay(`${job}\n`), { code: 5, out: "你好\n" }, "放行之后退出码和输出原样回来");
  const missing = await relay(`${JSON.stringify({ file: join(root, "没有"), args: [], env: {}, verbatim: false })}\n`);
  assert.equal(missing.code, 1);
  assert.match(missing.out, /ENOENT/, "起不来要在日志里留话");
  console.log("✓ 中转：没读到完整一行不开工，退出码和输出原样回来");
}

async function onWindows() {
  const { spawnMonitor } = await import("../src/monitor-spawn.js");
  const { reclaimState } = await import("../src/monitor-reclaim-evidence.js");
  const { processStartedAt } = await import("../src/proc.js");
  const { agentWrapPids, listProcesses } = await import("../../scripts/platform.mjs");
  const stage = join(root, "中文 目录");
  mkdirSync(stage);
  writeFileSync(join(stage, "日志.txt"), "第一行\nhit 命中\n");
  writeFileSync(join(stage, "a.ps1"), "\ufeffWrite-Output '脚本 你好'\nnode -e \"console.log('脚本里的 node 你好')\"\nexit 7\n");
  writeFileSync(join(stage, "package.json"), JSON.stringify({ name: "x", version: "1.0.0", scripts: { hi: "node -e \"console.log('npm 你好')\"" } }));
  let seq = 0;
  const start = (command: string) => {
    const logPath = join(root, "runs", `monitor-${++seq}.log`);
    const spawned = spawnMonitor({ command, cwd: stage, logPath, unitToken: `t${seq}` });
    assert.ok(!("error" in spawned), "error" in spawned ? spawned.error : "");
    started.push(spawned.pid);
    return { ...spawned, log: () => readFileSync(logPath, "utf8") };
  };
  const run = async (command: string) => {
    const monitor = start(command);
    const exit = new Promise<number | null>((resolve) => { monitor.onExit(resolve); });
    monitor.release();
    const code = await Promise.race([exit, sleep(60_000).then(() => "没退" as const)]);
    if (code === "没退") monitor.kill();
    return { code, out: monitor.log().replaceAll("\r", "") };
  };

  const cases: Array<[command: string, code: number, out: string | RegExp]> = [
    [`node -e "console.log('node 你好')"`, 0, "node 你好\n"],
    [`findstr hit "日志.txt"`, 0, "hit 命中\n"],
    [`type "日志.txt" | findstr hit`, 0, "hit 命中\n"],
    [`powershell -NoProfile -Command "Write-Output 'ps 你好'"`, 0, "ps 你好\n"],
    [`powershell -NoProfile -Command "Get-Item 不存在的"`, 1, /不存在的/],
    [`node -e "console.log('timeout /t 5')"`, 0, "timeout /t 5\n"],
    [`echo 等 timeout /t 5 >> "等.txt" & findstr /C:"timeout /t 5" "等.txt"`, 0, /^等 timeout \/t 5 *\n$/],
    ["timeout /t 1 >nul 2>nul || echo 退路", 0, "退路\n"],
    ["npm --version", 0, /^\d+\.\d+\.\d+\n$/],
    ["npm run hi", 0, /\nnpm 你好\n$/],
    ["echo 你好", 0, "你好\n"],
    [`echo a!b!c ^& "x&y" 100% && echo %NAVI_NONE%`, 0, `a!b!c & "x&y" 100% \n%NAVI_NONE%\n`],
    [`echo one& node -e "console.log('two')"& powershell -NoProfile -Command "'three'"& echo four`, 0, "one\ntwo\nthree\nfour\n"],
    [".\\a.ps1", 7, "脚本 你好\n脚本里的 node 你好\n"],
    [`node -e "process.exit(5)"`, 5, ""],
    ["exit -1073741819", 0xC0000005, ""],
    [`node -e "console.error('错误 输出')" & cmd /c exit 3`, 3, "错误 输出\n"],
    [`node -e "console.log('${"长".repeat(7_900)}'.length)"`, 0, "7900\n"],
  ];
  const git = "C:\\Program Files\\Git\\usr\\bin\\";
  if (existsSync(`${git}bash.exe`)) cases.push([`"${git}tail.exe" -n5 "日志.txt" | "${git}grep.exe" --line-buffered hit & "${git}bash.exe" -c "echo bash 你好; exit 4"`, 4, "hit 命中\nbash 你好\n"]);
  else console.log("   ~ 没装 Git Bash，跳过那一条");
  for (const [command, code, out] of cases) {
    const got = await run(command);
    const what = command.slice(0, 120);
    assert.equal(got.code, code, `${what} → ${JSON.stringify(got.out)}`);
    if (typeof out === "string") assert.equal(got.out, out, what); else assert.match(got.out, out, what);
  }
  console.log(`✓ Windows：${cases.length} 种命令都有输出、中文不乱码、退出码原样`);

  // 停掉：一刀收掉整棵树。命令起的后代把自己的号写进日志。
  const beat = `node -e "console.log('pid='+process.pid);setInterval(()=>console.log('beat'),100)"`;
  const pidIn = (text: string) => Number(/pid=(\d+)/.exec(text)?.[1]);
  const stopped = start(beat);
  stopped.release();
  await until("后代报到", () => pidIn(stopped.log()) > 0);
  assert.ok(agentWrapPids(listProcesses()).includes(stopped.pid), "重启脚本认得出它，不会当成旧服务的后代一起杀");
  const child = pidIn(stopped.log());
  stopped.kill();
  assert.equal(await stopped.waitExit(10_000), true);
  await until("后代跟着没了", () => !alive(child));
  console.log("✓ Windows：停掉收掉整棵树，重启脚本认得出它");

  // 没放行就撤：命令一个字都没跑。
  const held = start(`node -e "require('fs').writeFileSync('ran.txt','')"`);
  assert.equal(held.commandMayHaveStarted(), false);
  const left = new Promise<number | null>((resolve) => { held.onExit(resolve); });
  held.abandon();
  assert.equal(await left, 97);
  assert.equal(existsSync(join(stage, "ran.txt")), false);

  // Navi 没了：放行过的接着跑、接着写；没放行的自己退掉。
  const host = async (name: string, release: string, command: string) => {
    const log = join(root, "runs", `${name}.log`);
    execFileSync(process.execPath, [...process.execArgv, process.argv[1]!, "host", root, log, release, command], { stdio: "inherit" });
    const pid = Number(readFileSync(`${log}.pid`, "utf8"));
    started.push(pid);
    return { log: () => readFileSync(log, "utf8"), pid };
  };
  const survivor = await host("survivor", "go", beat);
  const size = survivor.log().length;
  await until("Navi 没了之后还在写", () => survivor.log().length > size + 20);
  // 重启后只剩库里那个号：还在跑认得出，没了就能下结论（不然跑完的会一直显示在盯）。
  const startedAt = await processStartedAt(survivor.pid);
  assert.equal(reclaimState(survivor.pid, startedAt, { unitToken: "survivor" }), "ours-alive");
  execFileSync("taskkill", ["/PID", String(survivor.pid), "/T", "/F"], { stdio: "ignore" });
  await until("按记下的 pid 收得掉", () => !alive(survivor.pid) && !alive(pidIn(survivor.log())));
  assert.equal(reclaimState(survivor.pid, startedAt, { unitToken: "survivor" }), "traceless");
  const orphan = await host("orphan", "hold", `node -e "require('fs').writeFileSync('ran.txt','')"`);
  await until("没放行的自己退掉", () => !alive(orphan.pid));
  assert.equal(existsSync(join(root, "ran.txt")), false);
  console.log("✓ Windows：Navi 没了，放行过的接着跑、按 pid 收得掉；没放行的一个字没跑就退了");
}
