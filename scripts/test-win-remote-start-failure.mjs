// win-remote:命令没起起来时不许进清理,杀树只杀自己那棵。
// 事故:cwd 不存在 → Start-Process 抛、$__p 是 $null → 旧版当成超时,从 PID 0 拍快照,对系统进程逐个强杀。
// 任何平台都查生成出来的那行脚本;PowerShell 5.1 的行为只有 Windows 上跑得了,那一段在别处跳过。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NOT_STARTED, killTreeLines } from "./win-remote/kill-tree.mjs";
import { parseReport, remoteWrapper } from "./win-remote/transport.mjs";
import { psq } from "./win-remote/ps.mjs";

const wrap = (over = {}) => remoteWrapper({ cmd: "exit 0", cwd: "D:\\ws", token: "0".repeat(18), timeout: 60_000, self: "127.0.0.1", port: 9, ...over });

// ── 生成的脚本 ────────────────────────────────────────────────────────────
const wrapper = wrap();
assert.ok(!/[\r\n]/.test(wrapper), "整段是一行:裸换行喂进 PTY 就是回车");
assert.ok(![0, 124].includes(NOT_STARTED), "没起起来的退出码既不是成功也不是超时");

const at = (s) => {
  const i = wrapper.indexOf(s);
  assert.ok(i >= 0, `wrapper 里有:${s}`);
  return i;
};
assert.match(wrapper, /\$__p=\$null; \$__why=''; try\{ \$__p=Start-Process [^}]*-ErrorAction Stop -WorkingDirectory \$__d \}catch\{/, "起进程先清空 $__p,失败当场接住");
assert.match(wrapper, /-not \(Test-Path -LiteralPath \$__d -PathType Container\)\)\{ \$__why='工作目录不存在: ' \+ \$__d/, "目录不存在要点名");
assert.ok(!wrap({ cwd: null }).includes("工作目录不存在"), "没指定目录就不提目录");
assert.match(wrapper, /if\(\$null -ne \$__p -and \$__job -ne \[IntPtr\]::Zero\)\{ try\{ \$__jobok=/, "没有进程就不进容器");
assert.match(wrapper, /if\(\$null -ne \$__p\)\{ \$null=\$__p\.Handle; \$null=\$__p\|Wait-Process -Timeout 60 /, "没有进程就不等;有就先攥住句柄");

const main = killTreeLines().find((l) => l.includes("WaitForExit"));
assert.ok(main.startsWith(`if($null -eq $__p){ $__e=${NOT_STARTED} } elseif(-not $__p.HasExited){ $__to=$true; `), "先判没起起来,再判超时");
for (const danger of ["& $__snap", "& $__kill", "::Terminate(", ".Kill("]) {
  assert.ok(main.indexOf(danger) > main.indexOf("$__to=$true"), `${danger} 只在真超时那一支里`);
  assert.ok(main.lastIndexOf(danger) < main.indexOf("} else { $__e=$__p.ExitCode }"), `${danger} 只在真超时那一支里`);
}
const line = (name) => killTreeLines().find((l) => l.startsWith(`${name}=`));
assert.match(line("$__snap"), /^\$__snap=\{param\([^)]*\) if\(\$__r0 -le 4 -or \$null -eq \$__b0\)\{ return \}; /, "无效的根返回空,而且排在查表之前");
assert.match(line("$__snap"), /\[int\]\$_\.ProcessId -gt 4 -and \$null -ne \$_\.CreationDate/, "0 和 4 进不了名单");
assert.match(line("$__snap"), /\$_\.CreationDate -ge \$__m\[\$__pp\]/, "孩子不能比父亲老");
assert.match(line("$__kill"), /^\$__kill=\{param\(\$__k\) if\(\$__k\.Id -le 4\)\{ return \}; /, "补刀自己也不碰 0 和 4");
assert.ok(!/taskkill/i.test(wrapper), "不靠 taskkill 展开进程树");

// 没起起来也照样收拾、照样回传,否则开发机要干等到硬期限。
assert.match(wrapper, /if\(\$__to\)\{ \$__t = \$__t \+ \$__nl \+ '\[win-remote\] 超时 60s/, "超时那句只在真超时时说");
assert.match(wrapper, /if\(\$null -eq \$__p\)\{ \$__t = \$__t \+ '\[win-remote\] 命令没起起来/, "没起起来有自己的说法");
const order = ["$null -eq $__p){ $__t", "; Remove-Item -LiteralPath $__o,$__r,$__s", "[WinRemote.Job]::Close($__job)", "Invoke-WebRequest"].map(at);
assert.deepEqual(order, [...order].sort((a, b) => a - b), "说明原因 → 删临时文件 → 关容器 → 回传");
assert.match(wrapper, /\?code=\$__e&started=\$\(\[int\]\(\$null -ne \$__p\)\)"/, "回传带上起没起起来");

// ── 开发机这头 ────────────────────────────────────────────────────────────
const report = (q) => parseReport(new URLSearchParams(q), "out");
assert.deepEqual(report("code=0&started=1"), { code: 0, out: "out" });
assert.deepEqual(report("code=-196608&started=1"), { code: -196608, out: "out" });
assert.deepEqual(report("code=125&started=0"), { code: 125, out: "out", notStarted: true });
for (const q of ["code=&started=1", "started=1", "code=abc"]) assert.equal(report(q).code, NOT_STARTED, `认不出退出码不能算通过:${q}`);

if (process.platform !== "win32") {
  console.log("✓ win-remote 没起起来不进清理(PowerShell 5.1 的行为段只在 Windows 上跑,这里跳过)");
  process.exit(0);
}

// ── 5.1 上的行为 ──────────────────────────────────────────────────────────
const dir = mkdtempSync(join(tmpdir(), "win-remote-start-"));
const PS = "powershell.exe";
const psFile = (name, text) => {
  const file = join(dir, name);
  writeFileSync(file, `\ufeff${text}`);
  return ["-NoProfile", "-NonInteractive", "-File", file];
};
try {
  // 进程表用假的,杀进程只打印:名单对不对,先不碰任何真进程。
  const fake = (rows) => `$script:asked=0; $__t0=[datetime]'2026-01-01'; $__rows=@(${rows.map(([id, pp, s]) => `[pscustomobject]@{ProcessId=${id};ParentProcessId=${pp};CreationDate=${s === null ? "$null" : `$__t0.AddSeconds(${s})`}}`).join(",")}); function Get-CimInstance { $script:asked++; $__rows }`;
  const table = fake([[0, 0, 0], [4, 0, 0], [236, 4, 0], [100, 50, 10], [101, 100, 11], [102, 101, 12], [103, 100, 5], [104, 103, 20], [105, 100, null], [200, 150, 12], [201, 150, 30]]);
  const ids = (label, expr) => `Write-Output ('${label}=' + ((@(${expr})|ForEach-Object{ $_.Id }) -join ','))`;
  const seen = (s) => `@([pscustomobject]@{Id=200;Born=$__t0.AddSeconds(${s})})`;
  const res = spawnSync(PS, psFile("snap.ps1", [
    table, ...killTreeLines().slice(0, 2),
    ids("null", "& $__snap $null $null @()"), ids("zero", "& $__snap 0 $__t0 @()"), ids("four", "& $__snap 4 $__t0 @()"), ids("noborn", "& $__snap 100 $null @()"),
    `Write-Output ('asked=' + $script:asked)`,
    ids("tree", "& $__snap 100 $__t0.AddSeconds(10) @()"),
    ids("seen", `& $__snap 100 $__t0.AddSeconds(10) ${seen(12)}`), ids("reused", `& $__snap 100 $__t0.AddSeconds(10) ${seen(11)}`),
    `$__p=$null; $script:asked=0`, ...killTreeLines(),
    `Write-Output ('dead=' + $__e + '/' + $__to + '/' + $__tree.Count + '/' + $script:asked + '/' + $__km)`,
  ].join("\n")), { encoding: "utf8" });
  const got = Object.fromEntries(res.stdout.trim().split(/\r?\n/).map((l) => l.split(/=(.*)/s).slice(0, 2)));
  assert.deepEqual(got, {
    null: "", zero: "", four: "", noborn: "", asked: "0",
    tree: "100,101,102", // 103 比父亲老(号是别人用剩的),连它的孩子 104 一起不算;105 没有创建时间
    seen: "100,101,102,200", // 之前拍到过、还是同一个进程
    reused: "100,101,102", // 同一个号,已经换人
    dead: `${NOT_STARTED}/False/0/0/`,
  }, res.stderr);

  // 整段 wrapper 真跑一遍,回传收在本机。进程全是这里自己起的。
  const run = async (over) => {
    let server;
    const reply = new Promise((resolve) => {
      server = createServer((req, r) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c)).on("end", () => {
          r.writeHead(204).end();
          resolve(parseReport(new URL(req.url, "http://x").searchParams, Buffer.concat(chunks).toString("utf8")));
        });
      });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const child = spawn(PS, psFile("wrapper.ps1", wrap({ cwd: dir, port: server.address().port, ...over })), { stdio: "ignore" });
    const gone = new Promise((r) => child.once("exit", r));
    try {
      return await Promise.race([reply, gone.then(() => new Promise((r) => setTimeout(r, 2000))).then(() => ({ code: null, out: "没有回传" }))]);
    } finally {
      await gone;
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  };

  const missing = await run({ cwd: join(dir, "nope") });
  assert.equal(missing.code, NOT_STARTED, missing.out);
  assert.equal(missing.notStarted, true);
  assert.ok(missing.out.includes(`工作目录不存在: ${join(dir, "nope")}`), missing.out);
  assert.ok(!missing.out.includes("超时"), missing.out);
  assert.equal((await run({ cmd: "Write-Output ok" })).code, 0);
  assert.equal((await run({ cmd: "cmd /c exit 7" })).code, 7);
  const own124 = await run({ cmd: "exit 124" });
  assert.equal(own124.code, 124);
  assert.ok(!own124.out.includes("超时"), "命令自己退 124 不说成超时");

  // 真超时:中间那层先退、孙子脱链;旁边那个不在树里的必须活着。
  const pidFile = join(dir, "grandchild.txt");
  const middle = `$q=Start-Process ping.exe -ArgumentList '-n 60 127.0.0.1' -WindowStyle Hidden -PassThru; [IO.File]::WriteAllText(${psq(pidFile)},[string]$q.Id)`;
  const bystander = spawn("ping.exe", ["-n", "120", "127.0.0.1"], { stdio: "ignore" });
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  try {
    const timed = await run({
      timeout: 6000,
      cmd: `$m=Start-Process powershell.exe -NoNewWindow -PassThru -ArgumentList '-NoProfile','-EncodedCommand','${Buffer.from(middle, "utf16le").toString("base64")}'\n$m.WaitForExit()\nWrite-Output ('GC=' + [IO.File]::ReadAllText(${psq(pidFile)}))\nStart-Sleep 60`,
    });
    assert.equal(timed.code, 124, timed.out);
    assert.match(timed.out, /超时 6s,已杀掉进程树.*已确认容器内全部退出/, timed.out);
    const grandchild = Number(/GC=(\d+)/.exec(timed.out)?.[1]);
    assert.ok(grandchild > 4, timed.out);
    assert.equal(alive(grandchild), false, "脱链的孙子也退了");
    assert.equal(alive(bystander.pid), true, "树外的进程没被碰");
  } finally {
    bystander.kill();
  }
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log("✓ win-remote 没起起来不进清理,超时只杀自己那棵树(含 PowerShell 5.1 实跑)");
