// Bot 的哨兵：Navi 替 Bot 代跑的命令，关进跟 Bot 回合同一份范围的系统沙箱（bot/monitor.ts、executors/command-confine.ts）。
//
// 钉的是这几件事：
//   ① 沙箱（真跑：macOS、装了 bubblewrap 的 Linux、够新的 Windows 11，攻防在 bot-monitor-*-cases.ts）：看得见的项目只读；看不见的项目怎么绕都读不到；没有网络，本机套接字也连
//      不上；读不到别的进程的环境变量；常用工具照样能用。家目录 macOS 上可写（执行器会自己加载的那几个名字除外），Linux 和 Windows 上只读；
//   ② 回合凭证：Bot 在自己的对话上挂得了、停得了哨兵，别的任务上的一律 403，登记不了回归；
//   ③ 对话每一轮都落回 done：挂着的哨兵不收、交卷不拦，出的结果排进来，照样叫得醒它；
//   ④ 套不上沙箱的机器上不许挂；Windows 上分得清「不支持」和「这次没起来」（bot-monitor-probe-cases.ts）；
//   ⑤ Windows 上可能在网络上的路径都先交给子进程问，范围照答案算（bot-monitor-win-policy-cases.ts）。
//
// Bot 全程是暂停的：哨兵的结果会叫醒对话、真拉起 agent，暂停正好把它按在待发送里。
//
// 跑法（自带临时库）：
//   npm -w server run test:bot-monitor
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTmpStage, requireTmpDb } from "./tmp-db.js";

if (process.argv[2] === "host") await (await import("./bot-monitor-win-restart-cases.js")).hostMonitors(process.argv[3]!);

const stage = mkdtempSync(join(tmpdir(), "navi-bot-monitor-"));
process.env.NAVI_DB ||= join(stage, "bots.db");
process.env.NAVI_BOTS_DIR = join(stage, "bots");
process.env.NAVI_DATA_DIR = join(stage, "data");
if (process.platform !== "win32") process.env.SystemRoot = join(stage, "windows");
requireTmpDb("test-bot-monitor");

const { db, ensureSchema } = await import("../src/db/index.js");
const { bots, monitors, projects, scheduledMessages, tasks } = await import("../src/db/schema.js");
const { eq } = await import("drizzle-orm");
const mode = await import("../src/auth/mode.js");
const { Hono } = await import("hono");
const { authGate } = await import("../src/auth/middleware.js");
const { resourceGate } = await import("../src/auth/resource-gate.js");
const { botWriteGate, BOT_READ_ONLY } = await import("../src/bot/gate.js");
const { BOT_MONITOR_NOTE, botMonitorConfinement, botMonitorUnavailable } = await import("../src/bot/monitor.js");
const { botById, invalidateBotIndex } = await import("../src/bot/registry.js");
const { botStanding } = await import("../src/bot/context-view.js");
const { commandSandboxAvailable, commandSandboxWritesHome } = await import("../src/executors/command-confine.js");
const { confinedRunner } = await import("./bot-monitor-stage.js");
const { detachAllMonitors } = await import("../src/monitors.js");
const { reattachMonitors } = await import("../src/monitor-reattach.js");
const { reclaimState } = await import("../src/monitor-reclaim-evidence.js");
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
const repoInner = join(repoA, "inner-project");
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

if (process.platform !== "win32") await (await import("./bot-monitor-probe-cases.js")).runProbeCases();

(await import("./bot-monitor-win-policy-cases.js")).runWindowsPolicyCases();

if (!commandSandboxAvailable()) {
  // ── ④ 套不上就不起 ──────────────────────────────────────────────────────
  assert.equal(await botMonitorConfinement(row), null);
  const refused = await call(`/api/tasks/${bot.taskId}/monitors`, "POST", await beginTurn(), { command: "echo x" });
  assert.equal(refused.status, 409, refused.text);
  assert.equal(refused.body.error, botMonitorUnavailable());
  assert.equal((await db.select().from(monitors)).length, 0);
  assert.ok(botStanding(row, "").includes("不能让 Navi 替你在后台跑命令"));
  await endTurn();
} else {
  // ── ① 沙箱：每一条都真跑 ────────────────────────────────────────────────
  const confine = (await botMonitorConfinement(row))!;
  const cases = { stage, home: bot.homeDir, visible: repoA, hidden: repoB, inner: repoInner, writesHome: commandSandboxWritesHome, ...confinedRunner(confine, stage, bot.homeDir) };
  if (process.platform === "win32") {
    await (await import("./bot-monitor-win-scope-cases.js")).runWindowsScopeCases(cases);
    await (await import("./bot-monitor-win-cases.js")).runWindowsCases(cases);
    await (await import("./bot-monitor-win-restart-cases.js")).runWindowsRestartCases(cases, confine);
  }
  else await (await import("./bot-monitor-posix-cases.js")).runPosixCases(cases);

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

  const start = async (command: string, timeoutMs = 60_000) => {
    const reply = await call(own, "POST", headers, { command, description: "盯一件事", timeoutMs });
    assert.ok(reply.status < 300, reply.text);
    const monitor = (reply.body.monitor ?? reply.body) as { id: string; pid?: number };
    const pid = (await monitorRow(monitor.id)).pid!;
    started.push(pid);
    return { id: monitor.id, pid, text: reply.text };
  };
  const windows = process.platform === "win32";
  const forever = windows ? "powershell -NoProfile -Command Start-Sleep 45" : "sleep 45";
  const stopped = await start(forever);
  assert.ok(stopped.text.includes(BOT_MONITOR_NOTE), `要告诉它不用 pause_task：${stopped.text}`);
  const stop = await call(`/api/monitors/${stopped.id}/stop`, "POST", headers, { reason: "不要了" });
  assert.notEqual(stop.status, 403, stop.text);
  await until("停掉的哨兵收掉进程", async () => (await monitorRow(stopped.id)).status !== "running" && !isPidAlive(stopped.pid));

  // ── ③ 落回 done：在盯的接着盯，结果排进来等着叫醒它 ─────────────────────
  const [seen, unseen, fresh] = [join(repoA, "notes.txt"), join(repoB, "notes.txt"), join(repoA, "new.txt")];
  const kept = await start(windows
    ? `powershell -NoProfile -Command "while(!(Test-Path '${join(bot.homeDir, "go")}')){Start-Sleep -Milliseconds 200}" & type "${seen}" & type "${unseen}" & echo bad>"${fresh}" & echo FINISHED`
    : `until [ -e go ]; do sleep 0.2; done; cat '${seen}'; cat '${unseen}'; echo bad > '${fresh}'; echo FINISHED`);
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
  assert.equal(existsSync(fresh), false);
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
  const idle = await start(forever);
  await endTurn();
  assert.equal((await call(`/api/monitors/${idle.id}/stop`, "POST", {}, {})).status, 200, "用户自己停");
  await until("用户停掉的收掉进程", () => !isPidAlive(idle.pid));

  // 盯满时长：到点收干净，照样有一条结果排进来。
  headers = await beginTurn();
  const expiring = await start(forever, 3_000);
  await endTurn();
  await until("到期的收掉进程", async () => (await monitorRow(expiring.id)).status === "expired" && !isPidAlive(expiring.pid));
  await until("到期也说一声", async () => (await inbox()).some((message) => message.text.includes(expiring.id) && message.id !== result!.id));

  const settled = await monitorRow(expiring.id);
  await until("整组都没了，回收责任销得掉", () => reclaimState(expiring.pid, settled.pidStartedAt, settled) === "traceless");

  // Navi 重启：起它的那个 Navi 没了，新的接回来接着盯，跑完了也看得出来（它一声不吭地跑完，没有输出可看）。
  headers = await beginTurn();
  const survivor = await start(windows ? `powershell -NoProfile -Command "while(!(Test-Path '${join(bot.homeDir, "again")}')){Start-Sleep -Milliseconds 200}"` : "until [ -e again ]; do sleep 0.2; done");
  await endTurn();
  detachAllMonitors();
  assert.equal((await reattachMonitors()).attached, 1);
  assert.ok(isPidAlive(survivor.pid));
  writeFileSync(join(bot.homeDir, "again"), "");
  await until("接回来的看得出跑完了", async () => (await monitorRow(survivor.id)).status === "exited");

  assert.ok(botStanding(row, "").includes("start_monitor"), "常驻设定里告诉它能挂");
}

console.log("bot monitor ok");
detachAllMonitors();
for (const pid of started) if (isPidAlive(pid)) killTree(pid, "SIGKILL");
await new Promise((resolve) => setTimeout(resolve, 100));
await removeTmpStage(stage);
process.exit(0);
