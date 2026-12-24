// 收下了的话，还没送到就出错：留着重投，恢复之后送到恰好一次。
//
// 接口答了「发出去了」，之后开台、起跑、读写库任何一步抛错都只说明这一次没送成。钉的是：
//   ① 调度台开不起来（连归还租约那一笔都写不进去）：退回待发送，恢复后送到一次；同一个原因会话里只说一遍；
//   ② 搭着别人那次开台等的那句，开台失败时一样退回；
//   ③ 再送也没用的（执行器不能常驻、调度台不在线时的原生命令）当场了结，原文和理由留在会话里；
//   ④ 用户按了「停止全组」：停之前说的都了结，不会自己又把团队拉起来 —— 开台途中的、搭着等的、正等着重投的都算；
//      说明写不写得成、开台最后是怎么断的，都不改变这个结局；
//   ⑤ 进程起来过、话已经交出去了才出错：不投第二遍，原文留在会话里；
//   ⑥ 普通任务的回复、让位交接、提问答复起跑前抛错：一样退回，恢复后送到一次。
//
// 跑法（自带临时库，执行器是假的）：
//   npm -w server run test:undelivered-retry
import "./isolated-data.js";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { installFakeClaude, settleFakeClaudes } from "./scheduled-messages-fixture.js";
import { releaseTmpDb, requireTmpDb } from "./tmp-db.js";

const stage = mkdtempSync(join(tmpdir(), "navi-undelivered-"));
const log = join(stage, "input.jsonl");
process.env.NAVI_DB = join(stage, "undelivered.db");
process.env.NAVI_RUNS_DIR = join(stage, "runs");
process.env.NAVI_UPLOADS_DIR = join(stage, "uploads");
process.env.NAVI_TEST_LEAD_LOG = log;
const bin = installFakeClaude(stage);
process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;
process.env.NAVI_TEST_AGENT_BIN = bin;
requireTmpDb("test-undelivered-retry");

const { db, dbClient, ensureSchema } = await import("../src/db/index.js");
const { projects, scheduledMessages, sessions, tasks } = await import("../src/db/schema.js");
const { eq } = await import("drizzle-orm");
const { ClaudeExecutor } = await import("../src/executors/claude.js");
const { sessionTranscriptPath } = await import("../src/transcript.js");
const { taskUploadNames } = await import("../src/uploads.js");
const { deliverPendingMessages, enqueueMessage, handDuePendingMessageToRun } = await import("../src/pending-messages.js");
const { haltTeam, teamIsLive } = await import("../src/team/session.js");
const { isRunning, isTurnClaimed } = await import("../src/runs.js");
const { api } = await import("../src/routes.js");
await ensureSchema();

const at = new Date().toISOString();
mkdirSync(join(stage, "repo"), { recursive: true });
await db.insert(projects).values({ id: "p", name: "p", repoPath: join(stage, "repo"), apiKeys: null, workflowId: null, createdAt: at } as never);

const post = async (path: string, body: unknown) => {
  const res = await api.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json() as Record<string, unknown> };
};
const rowsOf = (taskId: string) => db.select().from(scheduledMessages).where(eq(scheduledMessages.taskId, taskId));
const until = async (ready: () => boolean | Promise<boolean>, what: string, ms = 15_000) => {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await ready()) return; await new Promise((r) => setTimeout(r, 15)); }
  assert.fail(what);
};
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const count = (text: string, part: string) => text.split(part).length - 1;
const waiting = async (taskId: string, text: string) => {
  const row = (await rowsOf(taskId)).find((item) => item.text.includes(text));
  return row?.status === "pending" && !row.deliveringSince;
};
const allSent = async (taskId: string) => (await rowsOf(taskId)).every((row) => row.status === "sent");

// ── 团队：只换掉「起进程」那一下 ──────────────────────────────────────────
let openFault: string | null = null;
let opens = 0;
let onOpen: (() => void) | null = null;
const heard: string[] = [];
const hangUps: (() => void)[] = [];
ClaudeExecutor.prototype.openResident = function (opts) {
  opens++;
  if (openFault) throw new Error(openFault);
  heard.push(opts.prompt);
  if (onOpen) { queueMicrotask(onOpen); onOpen = null; }
  let hangUp = () => {};
  const ended = new Promise<void>((resolve) => { hangUp = resolve; });
  hangUps.push(hangUp);
  return {
    sessionId: "fake", commandLine: "", events: (async function* () { yield { kind: "turnEnd" }; await ended; yield { kind: "done", exitStatus: 0 }; })(),
    send: (text: string) => { heard.push(text); return true; },
    interrupt() {}, dropSession() {}, close: hangUp, kill: hangUp, cleanup: async () => ({ kind: "empty" }),
  } as never;
};
// 开台途中停一下：等工作区备好、还没起进程的那一段。
let hold: Promise<void> | null = null;
let held = false;
let prepareFault: string | null = null;
const prepare = ClaudeExecutor.prototype.prepareResume;
ClaudeExecutor.prototype.prepareResume = async function (...args) {
  if (hold) { held = true; await hold; }
  if (prepareFault) throw new Error(prepareFault);
  return prepare?.apply(this, args);
};
const team = async (id: string, lead = "claude") => {
  await db.insert(tasks).values({
    id, projectId: "p", title: id, body: "带队", mode: "team", status: "idle", agentType: lead, useWorktree: false,
    team: JSON.stringify({ lead, worker: "claude" }), createdAt: at, updatedAt: at,
  } as never);
  await db.insert(sessions).values({ id: `s-${id}`, taskId: id, role: "lead", agentType: lead, executor: lead, cwd: stage, startedAt: at } as never);
  mkdirSync(join(stage, "runs", id), { recursive: true });
  return { said: () => { const file = sessionTranscriptPath(id, `s-${id}`); return existsSync(file) ? readFileSync(file, "utf8") : ""; } };
};
// 写给会话的那句说明读库坏一次。
let noteFault = false;
const rawSelect = db.select.bind(db);
(db as unknown as { select: unknown }).select = (...args: unknown[]) => {
  if (noteFault && /noteToLead/.test(new Error().stack ?? "")) { noteFault = false; throw new Error("说明读不了"); }
  return (rawSelect as (...a: unknown[]) => unknown)(...args);
};
Error.stackTraceLimit = 50;
const heardTimes = (part: string) => heard.reduce((sum, text) => sum + count(text, part), 0);

console.log("① 调度台开不起来");
{
  const { said } = await team("t-open");
  const saved = await post("/uploads", { name: "附件.txt", dataUrl: `data:text/plain;base64,${Buffer.from("x").toString("base64")}` });
  openFault = "连接暂时不可用";
  await dbClient.execute(`CREATE TRIGGER lease_fail BEFORE UPDATE ON scheduled_messages
    WHEN OLD.delivering_since IS NOT NULL AND NEW.delivering_since IS NULL BEGIN SELECT RAISE(ABORT, '写不进去'); END`);
  assert.equal((await post("/tasks/t-open/reply", { text: "第一句", attachments: [saved.json.path] })).status, 202);
  await until(() => opens === 1, "没有试着开台");
  await pause(100);
  await dbClient.execute("DROP TRIGGER lease_fail");
  await until(() => opens >= 3, "没有接着重投");
  await until(() => waiting("t-open", "第一句"), "没有留在待发送");
  assert.equal(count(said(), "调度台启动失败：连接暂时不可用"), 1, "同一个原因只说一遍");
  assert.match(said(), /留在待发送里/);
  assert.deepEqual(await taskUploadNames("t-open"), [saved.json.id]);
  openFault = null;
  await until(() => allSent("t-open"), "恢复后没有补送");
  assert.equal(heardTimes("第一句"), 1, "送到恰好一次");
  assert.equal(heardTimes(String(saved.json.path)), 1, "附件跟着一起");
}

console.log("② 搭着别人那次开台等的那句");
{
  await team("t-join");
  openFault = "连接暂时不可用";
  let go = () => {};
  held = false;
  hold = new Promise((resolve) => { go = resolve; });
  await post("/tasks/t-join/reply", { text: "先说的" });
  await until(() => held, "没有走到开台途中");
  await post("/tasks/t-join/reply", { text: "跟着说的" });
  await pause(50);
  const before = opens;
  hold = null; go();
  await until(() => opens > before, "没有试着开台");
  await until(async () => await waiting("t-join", "先说的") && await waiting("t-join", "跟着说的"), "两句都该留在待发送");
  openFault = null;
  await until(() => allSent("t-join"), "恢复后没有补送");
  assert.deepEqual([heardTimes("先说的"), heardTimes("跟着说的")], [1, 1]);
}

console.log("③ 再送也没用的当场了结");
{
  const generic = await team("t-generic", "gemini");
  await post("/tasks/t-generic/reply", { text: "送给开不了台的" });
  await until(async () => (await rowsOf("t-generic"))[0]?.status === "canceled", "没有了结");
  await until(() => generic.said().includes("原文：送给开不了台的"), "原文没有留下");
  assert.match(generic.said(), /这句话未发送，已取消.*不支持常驻会话/);

  const native = await team("t-native");
  const before = opens;
  await enqueueMessage({ taskId: "t-native", text: "/compact" });
  await deliverPendingMessages("t-native");
  assert.equal((await rowsOf("t-native"))[0]?.status, "canceled");
  assert.match(native.said(), /排队消息未发送，已取消/);
  assert.equal(opens, before);

  await team("t-native-note");
  noteFault = true;
  await enqueueMessage({ taskId: "t-native-note", text: "/compact" });
  await deliverPendingMessages("t-native-note");
  assert.deepEqual([noteFault, (await rowsOf("t-native-note"))[0]?.status], [false, "canceled"], "说明没写成也照样了结");
}

console.log("④ 按了停止全组");
{
  // 开台途中停，另有一句搭着等；`during` = 停下之后、放它接着走之前再出点事。
  const haltWhileOpening = async (id: string, during: () => void = () => {}) => {
    const { said } = await team(id);
    const before = opens;
    let go = () => {};
    held = false;
    hold = new Promise((resolve) => { go = resolve; });
    await post(`/tasks/${id}/reply`, { text: "停之前说的" });
    await until(() => held, "没有走到开台途中");
    await post(`/tasks/${id}/reply`, { text: "搭着等的" });
    await pause(50);
    await haltTeam(id);
    during();
    hold = null; go();
    await until(async () => (await rowsOf(id)).every((row) => row.status === "canceled"), `${id}：停止没有了结`);
    await deliverPendingMessages(id);
    await pause(400);
    assert.deepEqual([opens, teamIsLive(id)], [before, false], `${id}：停了就别自己又开起来`);
    for (const text of ["停之前说的", "搭着等的"]) assert.ok(said().includes(`原文：${text}`), `${id}：原文没有留下`);
  };
  await haltWhileOpening("t-halt");
  await haltWhileOpening("t-halt-note", () => { noteFault = true; });
  assert.equal(noteFault, false, "没有走到写说明那一步");
  await haltWhileOpening("t-halt-fault", () => { prepareFault = "准备工作区也失败了"; });
  prepareFault = null;

  // 进程刚起来、还没挂上线的那一下停：首条已经交出去了，搭着等的那句不许再把团队开起来。
  {
    await team("t-halt-spawned");
    let go = () => {};
    held = false;
    hold = new Promise((resolve) => { go = resolve; });
    await post("/tasks/t-halt-spawned/reply", { text: "交出去了的" });
    await until(() => held, "没有走到开台途中");
    await post("/tasks/t-halt-spawned/reply", { text: "还搭着等的" });
    await pause(50);
    const opened = opens;
    let halted: Promise<void> | null = null;
    onOpen = () => { halted = haltTeam("t-halt-spawned"); };
    hold = null; go();
    await until(async () => (await rowsOf("t-halt-spawned")).every((row) => row.status !== "pending"), "没有了结");
    await halted;
    await pause(400);
    assert.deepEqual((await rowsOf("t-halt-spawned")).map((row) => [row.text, row.status]).sort(), [["交出去了的", "sent"], ["还搭着等的", "canceled"]].sort());
    assert.deepEqual([opens, teamIsLive("t-halt-spawned")], [opened + 1, false]);
  }

  // 没送成、正等着重投的时候停；还没到点的定时消息不动。
  const { said } = await team("t-halt-retry");
  openFault = "连接暂时不可用";
  await enqueueMessage({ taskId: "t-halt-retry", text: "明天再说的", mode: "timed", sendAt: new Date(Date.now() + 86_400_000) });
  await post("/tasks/t-halt-retry/reply", { text: "等着重投的" });
  await until(() => waiting("t-halt-retry", "等着重投的"), "没有退回待发送");
  await haltTeam("t-halt-retry");
  openFault = null;
  const before = opens;
  await pause(1_500);
  assert.deepEqual((await rowsOf("t-halt-retry")).map((row) => [row.text, row.status]).sort(), [["明天再说的", "pending"], ["等着重投的", "canceled"]].sort());
  assert.deepEqual([opens, teamIsLive("t-halt-retry")], [before, false]);
  assert.match(said(), /原文：等着重投的/);

  // 会话文件写不进去（异步报错）：服务不能跟着倒，话照样留着重投。
  await team("t-note-file");
  mkdirSync(sessionTranscriptPath("t-note-file", "s-t-note-file"));
  openFault = "连接暂时不可用";
  await post("/tasks/t-note-file/reply", { text: "说明写不进去" });
  await until(() => waiting("t-note-file", "说明写不进去"), "没有退回待发送");
  rmSync(sessionTranscriptPath("t-note-file", "s-t-note-file"), { recursive: true });
  openFault = null;
  await until(() => allSent("t-note-file"), "恢复后没有补送");
}

console.log("⑤ 话已经交出去了才出错");
{
  const { said } = await team("t-late");
  const before = opens;
  await dbClient.execute(`CREATE TRIGGER session_fail BEFORE INSERT ON sessions WHEN NEW.task_id = 't-late' BEGIN SELECT RAISE(ABORT, '存不下'); END`);
  await post("/tasks/t-late/reply", { text: "已经交出去的" });
  await until(() => allSent("t-late"), "交出去了就该记成已发送");
  await dbClient.execute("DROP TRIGGER session_fail");
  await deliverPendingMessages("t-late");
  await pause(400);
  assert.deepEqual([opens - before, heardTimes("已经交出去的")], [1, 1], "绝不投第二遍");
  assert.match(said(), /调度台启动失败：[\s\S]*原文：已经交出去的/);
}
for (const hangUp of hangUps) hangUp();

console.log("⑥ 普通任务起跑前抛错");
{
  // 起跑前那一段读库坏一次：只坏它，前后的读都是好的。
  let broken = false;
  let hits = 0;
  const select = db.select.bind(db);
  (db as unknown as { select: unknown }).select = (...args: unknown[]) => {
    if (broken && /prepareContinuationEntry/.test(new Error().stack ?? "")) { hits++; throw new Error("库暂时读不了"); }
    return (select as (...a: unknown[]) => unknown)(...args);
  };
  const input = (part: string) => count(existsSync(log) ? readFileSync(log, "utf8") : "", part);
  const single = async (id: string, status: string, more: Record<string, unknown> = {}) => {
    await db.insert(tasks).values({
      id, projectId: "p", title: id, body: "干活", mode: "single", status, agentType: "claude", useWorktree: false, createdAt: at, updatedAt: at, ...more,
    } as never);
    await db.insert(sessions).values({ id: `s-${id}`, taskId: id, role: "single", agentType: "claude", executor: "claude", cwd: join(stage, "repo"), startedAt: at } as never);
    mkdirSync(join(stage, "runs", id), { recursive: true });
    writeFileSync(sessionTranscriptPath(id, `s-${id}`), "");
  };
  const survives = async (id: string, text: string, start: () => Promise<unknown>) => {
    broken = true; hits = 0;
    await start();
    await until(() => hits > 0, `${id}：没有走到那一次读`);
    await until(() => waiting(id, text), `${id}：没有留在待发送`);
    broken = false;
    await until(() => allSent(id), `${id}：恢复后没有补送`);
    await until(() => !isRunning(id) && !isTurnClaimed(id), `${id}：没有跑完`);
    assert.equal(input(text), 1, `${id}：送到恰好一次`);
  };

  await single("t-reply", "done");
  await survives("t-reply", "一句回复", async () => assert.equal((await post("/tasks/t-reply/reply", { text: "一句回复" })).status, 202));

  await single("t-hand", "paused");
  await survives("t-hand", "排着的一句", async () => {
    await enqueueMessage({ taskId: "t-hand", text: "排着的一句" });
    assert.equal(await handDuePendingMessageToRun("t-hand"), true);
  });

  for (const [id, status] of [["t-ask", "paused"], ["t-ask-done", "done"]] as const) {
    await single(id, status);
    await db.update(tasks).set({ question: "选哪个？" }).where(eq(tasks.id, id));
    // 答复那一行写不进去：这一问还在，等于没答。
    await dbClient.execute(`CREATE TRIGGER answer_fail BEFORE INSERT ON scheduled_messages BEGIN SELECT RAISE(ABORT, '存不下'); END`);
    const refused = await api.request(`/tasks/${id}/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ answer: "没收下的" }) });
    assert.equal(refused.status, 500);
    await dbClient.execute("DROP TRIGGER answer_fail");
    assert.equal((await db.select().from(tasks).where(eq(tasks.id, id)))[0]!.question, "选哪个？");
    await survives(id, `选第一个-${status}`, async () => assert.equal((await post(`/tasks/${id}/answer`, { answer: `选第一个-${status}` })).status, 200));
  }
}

await settleFakeClaudes(stage);
await releaseTmpDb();
rmSync(stage, { recursive: true, force: true });
console.log("undelivered retry ok");
process.exit(0);
