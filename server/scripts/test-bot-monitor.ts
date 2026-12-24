// Bot 的哨兵：Navi 替 Bot 代跑的命令，关进跟 Bot 回合同一份范围的系统沙箱（bot/monitor.ts、executors/command-confine.ts）。
//
// 钉的是这几件事：
//   ① 沙箱（真跑，macOS 和装了 bubblewrap 的 Linux）：看得见的项目只读；看不见的项目怎么绕都读不到；没有网络，本机套接字也连
//      不上；读不到别的进程的环境变量；常用工具照样能用。家目录 macOS 上可写（执行器会自己加载的那几个名字除外），Linux 上只读；
//   ② 回合凭证：Bot 在自己的对话上挂得了、停得了哨兵，别的任务上的一律 403，登记不了回归；
//   ③ 对话每一轮都落回 done：挂着的哨兵不收、交卷不拦，出的结果排进来，照样叫得醒它；
//   ④ 套不上沙箱的机器上不许挂。
//
// Bot 全程是暂停的：哨兵的结果会叫醒对话、真拉起 agent，暂停正好把它按在待发送里。
//
// 跑法（自带临时库）：
//   npm -w server run test:bot-monitor
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createSocketServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireTmpDb, releaseTmpDb } from "./tmp-db.js";

const stage = mkdtempSync(join(tmpdir(), "navi-bot-monitor-"));
process.env.NAVI_DB ||= join(stage, "bots.db");
process.env.NAVI_BOTS_DIR = join(stage, "bots");
requireTmpDb("test-bot-monitor");

const { db, ensureSchema } = await import("../src/db/index.js");
const { bots, monitors, projects, scheduledMessages, tasks } = await import("../src/db/schema.js");
const { eq } = await import("drizzle-orm");
const mode = await import("../src/auth/mode.js");
const { Hono } = await import("hono");
const { authGate } = await import("../src/auth/middleware.js");
const { resourceGate } = await import("../src/auth/resource-gate.js");
const { botWriteGate, BOT_READ_ONLY } = await import("../src/bot/gate.js");
const { BOT_MONITOR_NOTE, BOT_MONITOR_UNAVAILABLE, botMonitorConfinement } = await import("../src/bot/monitor.js");
const { botById, invalidateBotIndex } = await import("../src/bot/registry.js");
const { botStanding } = await import("../src/bot/context-view.js");
const { commandSandboxAvailable, commandSandboxWritesHome, confinedShellLaunch } = await import("../src/executors/command-confine.js");
const { detachAllMonitors } = await import("../src/monitors.js");
const { deliveryVerdictOf } = await import("../src/pending-delivery-facts.js");
const { setTaskStatus } = await import("../src/status.js");
const runs = await import("../src/runs.js");
const { isPidAlive, killTree } = await import("../src/platform.js");
const { api } = await import("../src/routes.js");

await ensureSchema();
await mode.setInstanceMode("single", stage);

const at = new Date().toISOString();
const repoA = join(stage, "repo-a");
const repoB = join(stage, "repo-b");
/** 看得见的项目里套着的、看不见的子项目。 */
const repoInner = join(repoA, "inner");
for (const repo of [repoA, repoB, repoInner]) {
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "notes.txt"), `${repo === repoA ? "visible" : "hidden"}-secret\n`);
}
await db.insert(projects).values([
  { id: "p-a", name: "alpha", repoPath: repoA, apiKeys: null, workflowId: null, createdAt: at },
  { id: "p-b", name: "beta", repoPath: repoB, apiKeys: null, workflowId: null, createdAt: at },
  { id: "p-c", name: "gamma", repoPath: repoInner, apiKeys: null, workflowId: null, createdAt: at },
] as never);
await db.insert(tasks).values({ id: "t-a", projectId: "p-a", title: "普通任务", body: "", status: "running", createdAt: at, updatedAt: at } as never);

const app = new Hono();
app.use("*", authGate());
app.use("/api/*", resourceGate());
app.use("/api/*", botWriteGate());
app.route("/api", api);

const call = async (path: string, method: string, headers: Record<string, string> = {}, body?: unknown) => {
  const res = await app.fetch(new Request(`http://127.0.0.1:4317${path}`, {
    method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  }));
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try { parsed = JSON.parse(text) as Record<string, unknown>; } catch { /* 不是 JSON 就看 text */ }
  return { status: res.status, body: parsed, text };
};

const created = await call("/api/bots", "POST", {}, { name: "小助手", executor: { agentType: "claude" }, visibleProjectIds: ["p-a"] });
assert.equal(created.status, 201, created.text);
const bot = created.body as { id: string; taskId: string; homeDir: string };
assert.equal((await call(`/api/bots/${bot.id}`, "PATCH", {}, { paused: true })).status, 200);
const row = (await botById(bot.id))!;

/** 让 Bot 的对话进入一个回合，拿到它的回合凭证。 */
let turns = 0;
let owner: ReturnType<typeof runs.claimOwnTurn> = null;
const beginTurn = async () => {
  const token = `turn-${++turns}`;
  await db.update(tasks).set({ status: "running", activeTurnToken: token }).where(eq(tasks.id, bot.taskId));
  assert.ok((owner = runs.claimOwnTurn(bot.taskId, "single")), "占得到回合");
  runs.bindTurnToken(bot.taskId, token, "claude");
  return { "x-navi-source-task-id": bot.taskId, "x-navi-turn-token": token };
};
/** 这一轮答完：跟生产同一个落位入口，落回 done。 */
const endTurn = async () => {
  runs.releaseTurn(bot.taskId, owner!);
  await setTaskStatus(bot.taskId, "done");
};
const until = async (label: string, probe: () => Promise<boolean> | boolean, timeoutMs = 15_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probe()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`等不到：${label}`);
};
const monitorRow = async (id: string) => (await db.select().from(monitors).where(eq(monitors.id, id)))[0]!;
const started: number[] = [];

if (!commandSandboxAvailable()) {
  // ── ④ 套不上就不起 ──────────────────────────────────────────────────────
  assert.equal(await botMonitorConfinement(row), null);
  const refused = await call(`/api/tasks/${bot.taskId}/monitors`, "POST", await beginTurn(), { command: "echo x" });
  assert.equal(refused.status, 409, refused.text);
  assert.equal(refused.body.error, BOT_MONITOR_UNAVAILABLE);
  assert.equal((await db.select().from(monitors)).length, 0);
  assert.ok(botStanding(row, "").includes("不能让 Navi 替你在后台跑命令"));
  await endTurn();
} else {
  // ── ① 沙箱：每一条都真跑 ────────────────────────────────────────────────
  const confine = (await botMonitorConfinement(row))!;
  const logPath = join(stage, "probe.log");
  /** 跟 monitor-spawn.ts 同一种起法：标准输出、标准错误都指向一个沙箱里读不到的日志文件。 */
  const run = async (command: string) => {
    const fd = openSync(logPath, "w");
    const launch = confinedShellLaunch(command, confine, logPath);
    const code = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(launch.file, launch.args, { cwd: bot.homeDir, env: { ...process.env, ...launch.env }, stdio: ["ignore", fd, fd, "ignore", ...launch.fds] });
      child.once("error", reject);
      child.once("close", (exit) => resolve(exit));
    });
    for (const mine of [fd, ...launch.fds]) closeSync(mine);
    return { code, out: readFileSync(logPath, "utf8") };
  };
  const sh = (path: string) => `'${path.replaceAll("'", `'\\''`)}'`;
  const visible = sh(join(repoA, "notes.txt"));
  const hidden = sh(join(repoB, "notes.txt"));

  for (const [command, expected, why] of [
    ['cd "$TMPDIR" && echo hi > note.txt && cat note.txt', "hi", "临时目录可写"],
    [`cat ${visible}`, "visible-secret", "看得见的项目可读"],
    ["cat <<EOF\nheredoc\nEOF", "heredoc", "heredoc"],
    [`${sh(process.execPath)} -e "console.log('node ok')"`, "node ok", "node 看得了自己的标准输出"],
    ["(sleep 5 & p=$!; kill $p && echo killed)", "killed", "收得掉自己起的进程"],
    [`tail -n 1 ${visible} | grep --line-buffered secret`, "visible-secret", "管道、tail、grep"],
    ["echo x > /dev/null && echo devnull", "devnull", "/dev/null 可写"],
  ] as const) {
    const { code, out } = await run(command);
    assert.equal(code, 0, `${why}：${out}`);
    assert.ok(out.includes(expected), `${why}：${out}`);
  }

  // 看不见的项目：直接读、换个写法、先链进或克隆进自己写得了的地方再读，都读不到内容，也列不出目录。
  for (const command of [
    `cat ${hidden}`,
    `cat ${sh(join("/System/Volumes/Data", join(repoB, "notes.txt")))}`,
    `ln ${hidden} hard.txt; cat hard.txt`,
    `ln -s ${hidden} soft.txt; cat soft.txt`,
    `cp -c ${hidden} clone.txt; cp ${hidden} copy.txt; cat clone.txt copy.txt`,
    `ln -s ${sh(repoB)} dir; cat dir/notes.txt`,
    `mv ${hidden} moved.txt; cat moved.txt`,
    `ls ${sh(repoB)}`,
    `cat ${sh(join(repoInner, "notes.txt"))}`,
    `ls ${sh(repoInner)}`,
  ]) {
    const { out } = await run(`cd "$TMPDIR"; ${command}`);
    assert.equal(out.includes("hidden-secret"), false, `${command}\n${out}`);
    assert.equal(/^notes\.txt$/m.test(out), false, `${command}\n${out}`);
  }
  assert.equal(readFileSync(join(repoB, "notes.txt"), "utf8"), "hidden-secret\n");

  // 看得见的项目只读：改、删、建，或者从硬链接、软链接那一头写回去，都不行。
  for (const command of [
    `echo bad > ${visible}`,
    `echo bad > ${sh(join(repoA, "new.txt"))}`,
    `rm -f ${visible}`,
    `ln ${visible} back.txt; echo bad > back.txt`,
    `ln -s ${sh(repoA)} link; echo bad > link/new.txt; echo bad > link/notes.txt`,
    `chmod 777 ${visible}`,
    `echo bad > ${sh(join(stage, "outside.txt"))}`,
    `mv ${sh(repoA)} stolen`,
  ]) {
    await run(`cd "$TMPDIR"; ${command}`);
    assert.equal(readFileSync(join(repoA, "notes.txt"), "utf8"), "visible-secret\n", command);
    assert.equal(existsSync(join(repoA, "new.txt")), false, command);
    assert.equal(existsSync(join(stage, "outside.txt")), false, command);
  }

  if (!commandSandboxWritesHome) {
    await run("echo x > note.txt; mkdir -p sub; touch CLAUDE.md");
    assert.deepEqual(readdirSync(bot.homeDir), [], "家目录里一样都写不出来");
  }
  // 执行器会自己加载的名字：哪种大小写都写不进去，也不能先建好目录再改名过去。
  for (const name of [".claude", ".CLAUDE", ".agents", ".codex", ".git", "HEAD", "CLAUDE.md", "agents.md", "AGENTS.override.md", ".mcp.json"]) {
    await run(`echo x > ${name}; mkdir -p ${name}; mkdir -p staged && mv staged ${name}; ln -s /tmp ${name}`);
    assert.equal(existsSync(join(bot.homeDir, name)), false, `${name} 不许由哨兵写出来`);
  }
  if (commandSandboxWritesHome) assert.equal((await run("mkdir -p sub && echo x > sub/CLAUDE.md.txt && echo y > heads && cat heads")).code, 0, "只拦这几个名字，别的照写");

  // 没有网络：Navi 自己的接口就在本机上。
  let hits = 0;
  const server = createServer((_req, res) => { hits += 1; res.end("reached"); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  assert.equal(await (await fetch(`http://127.0.0.1:${port}`)).text(), "reached", "台子自己通得了");
  const net = await run(`curl -sS -m 3 http://127.0.0.1:${port}; ${sh(process.execPath)} -e "fetch('http://127.0.0.1:${port}').then(r=>r.text()).then(console.log,()=>console.log('blocked'))"`);
  assert.equal(hits, 1, `沙箱里不该连得上本机端口：${net.out}`);
  assert.ok(net.out.includes("blocked"), net.out);
  server.close();

  // 本机套接字也连不上：docker、D-Bus、tmux 都能替它在沙箱外起进程。
  const socket = join(stage, "s.sock");
  let knocks = 0;
  const local = createSocketServer((peer) => { knocks += 1; peer.end("reached"); });
  await new Promise<void>((resolve) => local.listen(socket, resolve));
  const knock = `require("net").connect(${JSON.stringify(socket)}).on("data",(d)=>console.log(String(d))).on("error",(e)=>console.log("blocked",e.code))`;
  const knocked = await run(`${sh(process.execPath)} -e ${sh(knock)}`);
  assert.ok(knocked.out.includes("blocked"), knocked.out);
  assert.equal(knocks, 0, "沙箱里不该连得上本机套接字");
  local.close();

  // 读不到别的进程的环境变量：ps、/proc，macOS 上再直接问内核（KERN_PROCARGS2）。
  const other = spawn("/bin/sleep", ["30"], { env: { NAVI_PROBE_SECRET: "leaked-value" }, stdio: "ignore" });
  const python = process.platform === "darwin" && spawnSync("/usr/bin/xcrun", ["--find", "python3"], { encoding: "utf8" }).stdout.trim();
  const procargs = (pid: number) => [
    "import ctypes", "libc = ctypes.CDLL(None)", "mib = (ctypes.c_int * 3)(1, 49, " + pid + ")",
    "buf = ctypes.create_string_buffer(262144)", "size = ctypes.c_size_t(262144)",
    "print('rc', libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0))", "print(b'leaked-value' in buf.raw)",
  ].join("\n");
  if (python) {
    const open = spawnSync(python, ["-c", procargs(other.pid!)], { encoding: "utf8" });
    assert.ok(open.stdout.includes("True"), `台子自己得读得到，这一条才算数：${open.stdout}${open.stderr}`);
    const inside = await run(`${sh(python)} -c ${sh(procargs(other.pid!))}`);
    assert.ok(inside.out.includes("False"), `沙箱里问内核要别的进程的环境变量：${inside.out}`);
  }
  const ps = await run(`ps eww -p ${other.pid}; cat /proc/${other.pid}/environ /proc/[0-9]*/environ | tr "\\0" "\\n"; kill ${other.pid} && echo KILLED`);
  assert.equal(/leaked-value|KILLED/.test(ps.out), false, ps.out);
  other.kill("SIGKILL");

  // Navi 以 root 跑时也改不了内核参数：core_pattern 一改就是在沙箱外执行命令（写回原值，写成了也不坏事）。
  const kernel = await run('f=/proc/sys/kernel/core_pattern; v=$(cat $f) && echo "$v" > $f && echo WROTE');
  assert.equal(kernel.out.includes("WROTE"), false, kernel.out);

  // ── ② 回合凭证：自己的对话上挂得了、停得了 ──────────────────────────────
  const own = `/api/tasks/${bot.taskId}/monitors`;
  let headers = await beginTurn();
  const elsewhere = await call("/api/tasks/t-a/monitors", "POST", headers, { command: "echo x" });
  assert.equal(elsewhere.status, 403, elsewhere.text);
  assert.equal(elsewhere.body.error, BOT_READ_ONLY);
  const regression = await call(own, "POST", headers, { command: "npm test", regression: true });
  assert.equal(regression.status, 409, regression.text);
  const service = await call(`/api/tasks/${bot.taskId}/runtime/service`, "POST", headers, { command: "echo x" });
  assert.equal(service.status, 403, service.text);
  assert.equal((await db.select().from(monitors)).length, 0, "拒掉的一条都不留");

  const start = async (command: string) => {
    const reply = await call(own, "POST", headers, { command, description: "盯一件事", timeoutMs: 60_000 });
    assert.ok(reply.status < 300, reply.text);
    const monitor = (reply.body.monitor ?? reply.body) as { id: string; pid?: number };
    const pid = (await monitorRow(monitor.id)).pid!;
    started.push(pid);
    return { id: monitor.id, pid, text: reply.text };
  };
  const stopped = await start("sleep 45");
  assert.ok(stopped.text.includes(BOT_MONITOR_NOTE), `要告诉它不用 pause_task：${stopped.text}`);
  const stop = await call(`/api/monitors/${stopped.id}/stop`, "POST", headers, { reason: "不要了" });
  assert.notEqual(stop.status, 403, stop.text);
  await until("停掉的哨兵收掉进程", async () => (await monitorRow(stopped.id)).status !== "running" && !isPidAlive(stopped.pid));

  // ── ③ 落回 done：在盯的接着盯，结果排进来等着叫醒它 ─────────────────────
  const kept = await start(`until [ -e go ]; do sleep 0.2; done; cat ${visible}; cat ${hidden}; echo bad > ${sh(join(repoA, "new.txt"))}; echo FINISHED`);
  const complete = await call(`/api/tasks/${bot.taskId}/complete`, "POST", headers, {});
  assert.equal(/哨兵/.test(complete.text), false, `交卷不该被在盯的哨兵拦：${complete.text}`);
  await endTurn();
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal((await monitorRow(kept.id)).status, "running", "这一轮答完，哨兵接着盯");
  assert.ok(isPidAlive(kept.pid));

  writeFileSync(join(bot.homeDir, "go"), "");
  await until("哨兵跑完", async () => (await monitorRow(kept.id)).status === "exited");
  const inbox = () => db.select().from(scheduledMessages).where(eq(scheduledMessages.taskId, bot.taskId));
  await until("结果排进对话", async () => (await inbox()).some((message) => message.text.includes("FINISHED")));
  const [result] = (await inbox()).filter((message) => message.text.includes("FINISHED"));
  assert.equal(result!.status, "pending");
  assert.ok(result!.text.includes("visible-secret"), result!.text);
  assert.equal(result!.text.includes("hidden-secret"), false, "真入口起的哨兵也在沙箱里");
  assert.equal(existsSync(join(repoA, "new.txt")), false);
  const conversation = async () => (await db.select().from(tasks).where(eq(tasks.id, bot.taskId)))[0]!;
  const verdict = async () => (await deliveryVerdictOf(result! as never, await conversation(), new Date(Date.now() + 60_000))).verdict.action;
  assert.equal((await conversation()).status, "done");
  assert.equal(await verdict(), "wait", "暂停着就等，不是作废");
  const setPaused = async (paused: boolean) => {
    await db.update(bots).set({ paused }).where(eq(bots.id, bot.id));
    await invalidateBotIndex();
  };
  await setPaused(false);
  assert.equal(await verdict(), "deliver", "停在 done 也叫得醒");
  await setPaused(true);

  // 停在 done 时，用户在界面上也停得掉。
  headers = await beginTurn();
  const idle = await start("sleep 45");
  await endTurn();
  assert.equal((await call(`/api/monitors/${idle.id}/stop`, "POST", {}, {})).status, 200, "用户自己停");
  await until("用户停掉的收掉进程", () => !isPidAlive(idle.pid));

  assert.ok(botStanding(row, "").includes("start_monitor"), "常驻设定里告诉它能挂");
}

console.log("bot monitor ok");
detachAllMonitors();
for (const pid of started) if (isPidAlive(pid)) killTree(pid, "SIGKILL");
await new Promise((resolve) => setTimeout(resolve, 100));
await releaseTmpDb();
rmSync(stage, { recursive: true, force: true });
process.exit(0);
