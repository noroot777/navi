// win-remote:命令没起起来时不许进清理,杀树只杀自己那棵。
// 事故:cwd 不存在 → Start-Process 抛、$__p 是 $null → 旧版当成超时,从 PID 0 拍快照,对系统进程逐个强杀。
// 任何平台都查生成出来的那行脚本;PowerShell 5.1 的行为只有 Windows 上跑得了,那一段在别处跳过。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NOT_STARTED, jobAssignLine, killTreeLines } from "./win-remote/kill-tree.mjs";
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
for (const danger of ["& $__snap", "::Terminate(", ".Kill("]) {
  assert.ok(main.indexOf(danger) > main.indexOf("$__to=$true"), `${danger} 只在真超时那一支里`);
  assert.ok(main.lastIndexOf(danger) < main.indexOf("} else { $__e=$__p.ExitCode }"), `${danger} 只在真超时那一支里`);
}
const line = (name) => killTreeLines().find((l) => l.startsWith(`${name}=`));
assert.match(line("$__snap"), /^\$__snap=\{param\(\$__known\) \$__known=@\([^}]*\$_\.Id -gt 4 -and \$null -ne \$_\.Born \}\); if\(\$__known\.Count -eq 0\)\{ return \}; /, "无效的根返回空,而且排在查表之前");
assert.match(line("$__snap"), /\[int\]\$_\.ProcessId -gt 4 -and \$null -ne \$_\.CreationDate/, "0 和 4 进不了名单");
assert.match(line("$__snap"), /\$_\.CreationDate -ge \$__m\[\$__pp\]/, "孩子不能比父亲老");
assert.match(line("$__snap"), /do\{.*\}while\(\$__add\.Count -gt 0\)/, "一直走到不再增加,不按层数截断");
assert.ok(!line("$__snap").includes("-lt "), "不按层数截断");
assert.match(line("$__pin"), /\.Handle; if\(\[Math\]::Abs\(.*\) -ge 1\)\{ \$__q=\$null \}/, "先攥句柄再核创建时间,对不上就不留句柄");
assert.ok(main.indexOf("& $__snap") < main.indexOf("::Terminate("), "名单在杀任何祖先之前拍全");
assert.deepEqual([...new Set(main.match(/\$[\w.]+\.Kill\(/g))], ["$__p.Kill(", "$__k.Q.Kill("], "只杀根和攥着句柄的成员");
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
  const table = fake([[0, 0, 0], [4, 0, 0], [236, 4, 0], [100, 50, 10], [101, 100, 11], [102, 101, 12], [103, 100, 5], [104, 103, 20], [105, 100, null], [200, 150, 12], [201, 150, 30], [202, 200, 31]]);
  const ids = (label, expr) => `Write-Output ('${label}=' + ((@(${expr})|ForEach-Object{ $_.Id }) -join ','))`;
  const born = (s) => (s === null ? "$null" : `$__t0.AddSeconds(${s})`);
  // held:攥着句柄、但进程已经退了的成员。
  const member = (id, s, held = false) => `[pscustomobject]@{Id=${id};Born=${born(s)};Q=${held ? "[pscustomobject]@{HasExited=$true}" : "$null"}}`;
  const snap = (...members) => `& $__snap @(${members.join(",")})`;
  const defs = killTreeLines().slice(0, killTreeLines().findIndex((l) => l.startsWith("$__tree=")));
  const deep = Array.from({ length: 40 }, (_, i) => [1000 + i, 999 + i, i]);
  const res = spawnSync(PS, psFile("snap.ps1", [
    table, ...defs,
    ids("null", snap(member("$null", null))), ids("zero", snap(member(0, 0))), ids("four", snap(member(4, 0))), ids("noborn", snap(member(100, null))),
    `Write-Output ('asked=' + $script:asked)`,
    ids("tree", snap(member(100, 10))),
    ids("seen", snap(member(100, 10), member(200, 12))), ids("reused", snap(member(100, 10), member(200, 11))),
    ids("held", snap(member(150, 9, true))), ids("lost", snap(member(150, 9))),
    ids("live", `& $__live @(${[member(100, 10), member(200, 11), member(150, 9, true)].join(",")})`),
    `$__p=$null; $script:asked=0`, ...killTreeLines(),
    `Write-Output ('dead=' + $__e + '/' + $__to + '/' + $__tree.Count + '/' + $script:asked + '/' + $__km)`,
    fake(deep), `Write-Output ('deep=' + @(${snap(member(1000, 0))}).Count)`,
  ].join("\n")), { encoding: "utf8" });
  const got = Object.fromEntries(res.stdout.trim().split(/\r?\n/).map((l) => l.split(/=(.*)/s).slice(0, 2)));
  assert.deepEqual(got, {
    null: "", zero: "", four: "", noborn: "", asked: "0",
    tree: "101,102", // 只返回新认出来的。103 比父亲老(号是别人用剩的),连它的孩子 104 一起不算;105 没有创建时间
    seen: "101,102,202", // 之前拍到过、还是同一个进程:接着从它往下找
    reused: "101,102", // 同一个号,已经换人
    held: "200,201,202", // 父亲已经死了,但号攥在手里:孩子照样认得出
    lost: "", // 死了又没攥住,不敢认
    live: "100",
    deep: "39", // 整条链,不止八层
    dead: `${NOT_STARTED}/False/0/0/`,
  }, res.stderr);

  // 整段 wrapper 真跑一遍,回传收在本机。进程全是这里自己起的。
  const run = async (over, edit = (w) => w) => {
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
    const child = spawn(PS, psFile("wrapper.ps1", edit(wrap({ cwd: dir, port: server.address().port, ...over }))), { stdio: "ignore" });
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

    // 没有容器时只靠快照:一条二十多层、全都还连着的链,一个都不许剩。
    // 必须 detached:不然 libuv 会把孩子收进它自己的容器,根一死整条链跟着走,漏杀就测不出来。
    const chain = join(dir, "chain.mjs");
    const depths = join(dir, "depths.txt");
    writeFileSync(chain, `import { spawn } from "node:child_process"; import { appendFileSync } from "node:fs";
const left = Number(process.argv[2]);
appendFileSync(${JSON.stringify(depths)}, left + " ");
if (left > 0) spawn(process.execPath, [process.argv[1], String(left - 1)], { detached: true, windowsHide: true, stdio: "ignore" }).unref();
setTimeout(() => {}, 90_000);`);
    const noJob = await run({ timeout: 10_000, cmd: `& ${psq(process.execPath)} ${psq(chain)} 24` }, (w) => {
      assert.ok(w.includes(jobAssignLine()));
      return w.replace(jobAssignLine(), "$__jobok=$false");
    });
    assert.equal(noJob.code, 124, noJob.out);
    assert.match(readFileSync(depths, "utf8"), / 0 $/, "超时之前整条链都起来了");
    assert.ok(Number(/已杀掉进程树\((\d+) 个进程,Job 容器不可用\)/.exec(noJob.out)?.[1]) >= 26, noJob.out);
    const rest = spawnSync(PS, ["-NoProfile", "-Command", "@(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like '*chain.mjs*' }).Count"], { encoding: "utf8" });
    assert.equal(rest.stdout.trim(), "0", "深层后代全退了");
    assert.equal(alive(bystander.pid), true, "树外的进程没被碰");
  } finally {
    bystander.kill();
  }
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log("✓ win-remote 没起起来不进清理,超时只杀自己那棵树(含 PowerShell 5.1 实跑)");
