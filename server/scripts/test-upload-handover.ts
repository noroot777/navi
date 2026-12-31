// 一份附件交给另一条任务（uploads.ts handUploads、bot/files.ts botHandover）。
//
// 上传的文件只归一条任务，带着它去别的任务要另记一条引用：接力靠它认出要带走哪几份，多人模式靠它让那条任务里的人打得开。
// 钉的是：
//   ① Bot 派活：attachments 里的跟建任务同一笔交过去，说明紧贴在路径后面接力照样带走，原对话还有它；
//      正文写到了却没放进 attachments 的、不是用户发给它的，整条不建；
//   ② Bot 代答：同一套核对，退回的不认领那一问；交过去的跟认领同一笔；
//   ③ 用户拿已经归了别处的附件建任务、回复，新任务也有它；
//   ④ 接力移回时，交给过这条任务的那份算「本来就在它上面」；删任务连引用一起删；
//   ⑤ 多人模式：Bot 转交后同项目的人打得开、项目外的打不开；自己读不到的交不出去；任务的回合凭证只交得出自己手里的，
//      拿不走 owner 别处的私有附件（还没归属的也一样，建任务、回复、代答各走一遍）；它自己传的交得出去；
//      没有本机身份的（接力代理）一份都交不出去；
//   ⑥ 操作被拒绝就一份都不交（过期的闸口、没写主题的讨论、带附件的 /compact、撞了版本的批注、要等的任务刚没了），
//      收下了就一定交（直接起跑的回复、讨论、闸口意见、批注、等任务完成的消息）；
//   ⑦ 送给团队调度台的话先收下再送：附件写不进库就一个字都不送、什么都不留；送到了附件一定在；
//      收下之后进程没了，开机补送，附件早就在。
//
// 跑法（自带临时库）：
//   npm -w server run test:upload-handover
import "./isolated-data.js";
import assert from "node:assert/strict";
import { createWriteStream, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { requireTmpDb, releaseTmpDb } from "./tmp-db.js";

const stage = mkdtempSync(join(tmpdir(), "navi-upload-handover-"));
process.env.NAVI_DB = join(stage, "handover.db");
process.env.NAVI_BOTS_DIR = join(stage, "bots");
process.env.NAVI_RUNS_DIR = join(stage, "runs");
process.env.NAVI_UPLOADS_DIR = join(stage, "uploads");
requireTmpDb("test-upload-handover");

const { db, dbClient, ensureSchema } = await import("../src/db/index.js");
const { projects, queueItems, scheduledMessages, sessions, tasks, uploadRefs, uploads } = await import("../src/db/schema.js");
const { eq } = await import("drizzle-orm");
const mode = await import("../src/auth/mode.js");
const store = await import("../src/auth/store.js");
const visibility = await import("../src/auth/visibility.js");
const { SINGLE_ACTOR } = await import("../src/auth/context.js");
const { Hono } = await import("hono");
const { authGate } = await import("../src/auth/middleware.js");
const { resourceGate } = await import("../src/auth/resource-gate.js");
const { botWriteGate } = await import("../src/bot/gate.js");
const { botById } = await import("../src/bot/registry.js");
const { noteBotInputTarget } = await import("../src/bot/turn-target.js");
const { collectUploads } = await import("../src/handoff-uploads.js");
const { questionOccurrenceOf } = await import("../src/task-wait-ownership.js");
const { setTaskQuestion } = await import("../src/task-question.js");
const { sessionTranscriptPath } = await import("../src/transcript.js");
const { handableUploads, localUploadNames, readableUploads, registerUpload, taskUploadNames } = await import("../src/uploads.js");
const { attachmentsPrompt } = await import("../src/util.js");
const { waitForGate } = await import("../src/duet/gates.js");
const { deliverPendingMessages, enqueueMessage, reclaimStaleDeliveries } = await import("../src/pending-messages.js");
const { attachLead, teamIsLive } = await import("../src/team/session.js");
const { isTurnClaimed } = await import("../src/runs.js");
const { api } = await import("../src/routes.js");

await ensureSchema();
await mode.setInstanceMode("single", stage);

const at = new Date().toISOString();
for (const dir of ["repo", "other"]) mkdirSync(join(stage, dir), { recursive: true });
await db.insert(projects).values([
  { id: "p", name: "p", repoPath: join(stage, "repo"), apiKeys: null, workflowId: null, createdAt: at },
  { id: "p-other", name: "other", repoPath: join(stage, "other"), apiKeys: null, workflowId: null, createdAt: at },
] as never);

const app = new Hono();
app.use("*", authGate());
app.use("/api/*", resourceGate());
app.use("/api/*", botWriteGate());
app.route("/api", api);
type Headers = Record<string, string>;
const call = async (path: string, method: string, headers: Headers = {}, body?: unknown) => {
  const res = await app.fetch(new Request(`http://127.0.0.1:4317${path}`, {
    method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  }));
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(text); } catch { /* 附件本体不是 JSON */ }
  return { status: res.status, text, json };
};
const upload = async (name: string, headers: Headers = {}) => {
  const saved = await call("/api/uploads", "POST", headers, { name, dataUrl: `data:text/plain;base64,${Buffer.from(name).toString("base64")}` });
  assert.equal(saved.status, 200, saved.text);
  return { path: String(saved.json.path), name: String(saved.json.id) };
};
const taskRow = async (id: string) => (await db.select().from(tasks).where(eq(tasks.id, id)))[0]!;
const taskCount = async () => (await db.select({ id: tasks.id }).from(tasks)).length;

/** 一个 Bot，用户在对话里发给过它这几份；它正拿着回合凭证。派出去的任务被「全部停下」按住，不起执行器。 */
const talkingBot = async (name: string, files: { path: string }[], headers: Headers = {}) => {
  const made = await call("/api/bots", "POST", headers, { name, executor: { agentType: "claude" } });
  assert.equal(made.status, 201, made.text);
  const bot = (await botById(String(made.json.id)))!;
  const sessionId = `s-${bot.id}`;
  await db.insert(sessions).values({ id: sessionId, taskId: bot.taskId, role: "single", agentType: "claude", executor: "claude", startedAt: at } as never);
  const file = sessionTranscriptPath(bot.taskId, sessionId);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `\x1e${JSON.stringify({ t: "user", agent: "claude", at, turnStartedAt: at, text: `看看${attachmentsPrompt(files.map((item) => item.path))}` })}\n`);
  await db.update(tasks).set({ dispatchHoldAt: at, status: "running", activeTurnToken: `turn-${bot.id}` }).where(eq(tasks.id, bot.taskId));
  await noteBotInputTarget(bot, `dir-${bot.id}`, null);
  const as = { "x-navi-source-task-id": bot.taskId, "x-navi-turn-token": `turn-${bot.id}` };
  const dispatch = (body: Record<string, unknown>) =>
    call("/api/bot-turn/dispatch", "POST", as, { projectId: "p", title: "改文件", directionToken: `dir-${bot.id}`, ...body });
  return { bot, as, dispatch };
};
/** 接力会带走哪几份。 */
const packed = async (taskId: string, userId: string | null = null) =>
  (await collectUploads(await taskUploadNames(taskId), [(await taskRow(taskId)).body], [], true, await readableUploads(userId))).map((item) => item.name);

// ── ① 派活 ────────────────────────────────────────────────────────────────
const original = await upload("原件.txt");
const second = await upload("第二份.txt");
await db.insert(tasks).values({ id: "t-home", projectId: "p", title: "原来的", body: "", status: "backlog", createdAt: at, updatedAt: at } as never);
const helper = await talkingBot("小助手", [original, second]);
let handedTask = "";
{
  const before = await taskCount();
  const body = `根据${original.path}修改`;
  const bare = await helper.dispatch({ body });
  assert.equal(bare.status, 400, bare.text);
  assert.ok(String(bare.json.error).includes(original.path) && !String(bare.json.error).includes(second.path));
  const foreign = await upload("没发给它.txt");
  assert.equal((await helper.dispatch({ body: "看附件", attachments: [foreign.path] })).status, 400);
  assert.equal((await helper.dispatch({ body: "看附件", attachments: "x" })).status, 400);
  assert.equal(await taskCount(), before, "退回的不留半条任务");

  const sent = await helper.dispatch({ body, attachments: [original.path] });
  assert.equal(sent.status, 201, sent.text);
  handedTask = String(sent.json.id);
  assert.equal((await taskRow(handedTask)).body, body + attachmentsPrompt([original.path]));
  assert.deepEqual(await taskUploadNames(handedTask), [original.name]);
  assert.deepEqual(await packed(handedTask), [original.name], "接力带走的就是这一份");

  const again = await helper.dispatch({ body: "再做一件", attachments: [original.path, original.path] });
  assert.deepEqual(await packed(String(again.json.id)), [original.name], "同一份能交给好几条任务");
  assert.deepEqual(await taskUploadNames(handedTask), [original.name], "先交的那条还有它");
  const plain = await helper.dispatch({ body: "不带附件" });
  assert.equal((await taskRow(String(plain.json.id))).body, "不带附件");
}

// ── ② 代答 ────────────────────────────────────────────────────────────────
{
  await setTaskQuestion({ taskId: handedTask, question: "按哪一份改？" });
  // 同队前面有人在跑，答复就只排着，不会真起执行器。
  await db.insert(tasks).values({ id: "t-ahead", projectId: "p", title: "前面在跑", body: "", status: "running", createdAt: at, updatedAt: at } as never);
  await db.insert(queueItems).values(["t-ahead", handedTask].map((taskId, position) => ({ taskId, queueId: "q", position, createdAt: at })) as never);
  await db.update(tasks).set({ status: "paused" }).where(eq(tasks.id, handedTask));
  const occurrence = questionOccurrenceOf(await taskRow(handedTask));
  const answer = (body: Record<string, unknown>) => call(`/api/tasks/${handedTask}/answer`, "POST", helper.as, { questionOccurrence: occurrence, ...body });
  const bare = await answer({ answer: `按${second.path}改` });
  assert.equal(bare.status, 400, bare.text);
  assert.ok((await taskRow(handedTask)).question, "退回的不算答过");
  const answered = await answer({ answer: `按${second.path}改`, attachments: [second.path] });
  assert.equal(answered.status, 200, answered.text);
  assert.deepEqual((await taskUploadNames(handedTask)).sort(), [original.name, second.name].sort());
}

// ── ③ 用户拿归了别处的附件建任务、回复 ────────────────────────────────────
{
  const made = await call("/api/tasks", "POST", {}, { projectId: "p", title: "第一条", body: "看", attachments: [original.path] });
  assert.equal(made.status, 201, made.text);
  assert.deepEqual(await taskUploadNames(String(made.json.id)), [original.name]);
  const later = new Date(Date.now() + 3_600_000).toISOString();
  const replied = await call("/api/tasks/t-home/reply", "POST", {}, { text: "看这份", attachments: [original.path], sendAt: later });
  assert.equal(replied.status, 202, replied.text);
  assert.deepEqual(await taskUploadNames("t-home"), [original.name]);
}

// ── ④ 移回与删除 ──────────────────────────────────────────────────────────
{
  assert.deepEqual([...(await localUploadNames([original.name], "t-home")).boundToTask], [original.name]);
  assert.deepEqual([...(await localUploadNames([second.name], "t-home")).boundToTask], []);
  assert.ok((await call("/api/tasks/t-home", "DELETE")).status < 300);
  assert.deepEqual(await db.select().from(uploadRefs).where(eq(uploadRefs.taskId, "t-home")), []);
}

// ── ⑥ 被拒绝的不交，收下的必交 ────────────────────────────────────────────
{
  const add = (id: string, more: Record<string, unknown> = {}) => db.insert(tasks).values({
    id, projectId: "p", title: id, body: "", mode: "single", agentType: "claude", status: "done", createdAt: at, updatedAt: at, ...more,
  } as never);
  // 归了别处的（要记引用）和还没归属的（要改归属）各一份：两种写入都得跟着操作的成败走。
  const fresh = await upload("还没归属.txt");
  const files = [original.path, fresh.path];
  const names = [original.name, fresh.name].sort();
  const loose = async () => (await db.select().from(uploads).where(eq(uploads.file, fresh.name)))[0]!.taskId === null;
  const release = () => db.update(uploads).set({ taskId: null }).where(eq(uploads.file, fresh.name));
  const nothing = async (id: string, label: string) => {
    assert.deepEqual(await taskUploadNames(id), [], `${label}：不留引用`);
    assert.ok(await loose(), `${label}：不改归属`);
  };
  const everything = async (id: string, label: string) => {
    for (let i = 0; i < 200 && ((await taskUploadNames(id)).length < 2 || isTurnClaimed(id)); i++) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual((await taskUploadNames(id)).sort(), names, `${label}：全交过去`);
    await release();
  };

  const duet = JSON.stringify({ voiceA: "claude", voiceB: "claude", topic: "聊聊", gateG1: "on" });
  await add("t-gate", { mode: "duet", duet, status: "awaiting_review" });
  void waitForGate("t-gate", 2);
  const stale = await call("/api/tasks/t-gate/gate", "POST", {}, { kind: "inject", text: "看这份", attachments: files, expectedVersion: 1 });
  assert.equal(stale.status, 409, stale.text);
  await nothing("t-gate", "过期的闸口");
  await add("t-gate-ok", { mode: "duet", duet, status: "awaiting_review" });
  const injected = await call("/api/tasks/t-gate-ok/gate", "POST", {}, { kind: "inject", text: "看这份", attachments: files });
  assert.equal(injected.status, 200, injected.text);
  await everything("t-gate-ok", "闸口意见");

  await add("t-talk", { workflowMode: "free" });
  assert.equal((await call("/api/tasks/t-talk/discussions", "POST", {}, { topic: " ", attachments: files })).status, 409);
  await nothing("t-talk", "没写主题的讨论");
  const single = await call("/api/tasks/t-talk/discussions", "POST", {}, {
    topic: "聊聊", rounds: 1, attachments: files, guests: [{ agentType: "codex" }],
  });
  assert.equal(single.status, 409);
  await nothing("t-talk", "讨论者不足，拒绝时附件仍可用于重发");
  const talk = await call("/api/tasks/t-talk/discussions", "POST", {}, { topic: "聊聊", rounds: 1, attachments: files, guests: [{ agentType: "codex" }, { agentType: "claude" }] });
  assert.equal(talk.status, 201, talk.text);
  await everything("t-talk", "讨论");

  await add("t-reply");
  assert.equal((await call("/api/tasks/t-reply/reply", "POST", {}, { text: "/compact", attachments: files })).status, 409);
  await nothing("t-reply", "带附件的 /compact");
  // 这里起不了真执行器（测试进程一律拦下），原话仍留在会话里，附件跟着它算交过了。
  const replied = await call("/api/tasks/t-reply/reply", "POST", {}, { text: "看这份", attachments: files });
  assert.equal(replied.status, 202, replied.text);
  await everything("t-reply", "直接起跑的回复");

  await add("t-note");
  const batch = (comment: string) => ({
    id: "batch", taskId: "t-note", createdAt: Date.now(), gen: "g", serviceId: "web",
    items: [{
      id: "pa-1", number: 1, tool: "pin", documentId: "d", gen: "g", serviceId: "web", comment, points: [{ x: 1, y: 1 }], element: null,
      context: { route: "/", scroll: { x: 0, y: 0 }, viewport: { width: 1000, height: 700, scale: 1 }, capturedAt: 1_800_000_000_000 },
    }],
    evidence: files.map((path, index) => ({ id: `e${index}`, annotationId: "pa-1", source: "user-paste", capturedAt: 1_800_000_000_000, missing: [], path })),
  });
  const save = (comment: string, revision: number, evidence = true) => call("/api/tasks/t-note/annotation-batches/batch", "PUT", {}, {
    revision, batch: { ...batch(comment), ...(evidence ? {} : { evidence: [] }) },
  });
  assert.equal((await save("第一版", 1, false)).status, 200);
  assert.equal((await save("另一个标签页", 1)).status, 409);
  await nothing("t-note", "撞了版本的批注");
  const noted = await save("第二版", 2);
  assert.equal(noted.status, 200, noted.text);
  await everything("t-note", "批注");

  await add("t-after");
  await add("t-first", { status: "running" });
  const later = async (afterTaskId: string) => enqueueMessage({
    taskId: "t-after", text: "看这份", attachments: files, handed: await handableUploads(SINGLE_ACTOR, files), mode: "after", afterTaskId, ownerUserId: null,
  });
  await assert.rejects(later("t-gone"));
  await nothing("t-after", "要等的任务刚没了");
  await later("t-first");
  await everything("t-after", "等任务完成的消息");
}

// ── ⑦ 团队：先收下再送 ────────────────────────────────────────────────────
{
  await db.insert(tasks).values({
    id: "t-team", projectId: "p", title: "团队", body: "", mode: "team", status: "idle", agentType: "codex",
    team: JSON.stringify({ lead: "codex", worker: "codex" }), createdAt: at, updatedAt: at,
  } as never);
  await db.insert(sessions).values({ id: "s-lead", taskId: "t-team", role: "lead", agentType: "codex", executor: "codex", cwd: stage, startedAt: at } as never);
  mkdirSync(join(stage, "runs", "t-team"), { recursive: true });
  const heard: string[] = [];
  let deaf = false;
  let hangUp = () => {};
  const ended = new Promise<void>((resolve) => { hangUp = resolve; });
  // 真调度台只换掉进程那一头：收下就记一笔。
  attachLead({
    taskId: "t-team", sessId: "s-lead", cliSessionId: "c", agentType: "codex", ownerUserId: null, executorId: null, model: null, reasoningEffort: null, cwd: stage,
    handle: {
      sessionId: "c", commandLine: "", events: (async function* () { await ended; yield { kind: "turnEnd" }; yield { kind: "done", exitStatus: 0 }; })(),
      send: (text: string) => { if (deaf) return false; heard.push(text); return true; },
      interrupt() {}, dropSession() {}, close: () => hangUp(), kill: () => hangUp(), cleanup: async () => ({ kind: "empty" }),
    },
    out: createWriteStream(join(stage, "runs", "t-team", "s-lead.md"), { flags: "a" }), busy: false, turnStart: null, pending: [], notices: [],
    pendingCredential: null, wantedStatus: null, statusTimer: null, retired: false, holder: "h", idleTimer: null, closing: null,
  } as never);
  const rows = () => db.select().from(scheduledMessages).where(eq(scheduledMessages.taskId, "t-team"));
  const until = async (ready: () => Promise<boolean>, what: string) => {
    for (let i = 0; i < 400; i++) { if (await ready()) return; await new Promise((resolve) => setTimeout(resolve, 10)); }
    assert.fail(what);
  };
  const file = await upload("给团队.txt");
  const say = (text: string) => call("/api/tasks/t-team/reply", "POST", {}, { text, attachments: [file.path] });

  await dbClient.execute("CREATE TRIGGER handover_fail BEFORE UPDATE ON uploads WHEN NEW.task_id = 't-team' BEGIN SELECT RAISE(ABORT, '存不下'); END");
  assert.equal((await say("第一次")).status, 500, "没收下就如实说没收下");
  await dbClient.execute("DROP TRIGGER handover_fail");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual([heard, await rows(), await taskUploadNames("t-team")], [[], [], []], "没收下的一个字都不送");

  assert.equal((await say("第二次")).status, 202);
  assert.deepEqual(await taskUploadNames("t-team"), [file.name], "答「发出去了」的时候附件已经在");
  await until(async () => heard.length === 1 && (await rows())[0]?.status === "sent", "没有送进调度台");
  assert.ok(heard[0]!.includes("第二次") && heard[0]!.includes(file.path));

  // 调度台没收下：不记成已发送，退回待发送，收得下了自己补上，附件一直在。
  deaf = true;
  const retried = await upload("没收下的.txt");
  assert.equal((await call("/api/tasks/t-team/reply", "POST", {}, { text: "没收下", attachments: [retried.path] })).status, 202);
  const missed = async () => (await rows()).find((row) => row.text === "没收下")!;
  await until(async () => !(await missed()).deliveringSince, "没有退回待发送");
  assert.deepEqual([(await missed()).status, heard.length], ["pending", 1]);
  deaf = false;
  await until(async () => (await missed()).status === "sent", "收得下了却没有补送");
  assert.equal(heard.length, 2);
  assert.ok(heard[1]!.includes(retried.path) && (await taskUploadNames("t-team")).includes(retried.name));

  const next = await upload("再给团队.txt");
  await enqueueMessage({ taskId: "t-team", text: "第三次", attachments: [next.path], handed: await handableUploads(SINGLE_ACTOR, [next.path]), ownerUserId: null, leased: true });
  await deliverPendingMessages("t-team");
  assert.equal(heard.length, 2, "正在当场送的那一句，扫描不来抢");
  await reclaimStaleDeliveries();
  await deliverPendingMessages("t-team");
  await until(async () => heard.length === 3 && (await rows()).every((row) => row.status === "sent"), "开机没有补送");
  assert.deepEqual((await taskUploadNames("t-team")).sort(), [file.name, retried.name, next.name].sort());
  hangUp();
  await until(async () => !teamIsLive("t-team"), "调度台没有收场");
}

// ── ⑤ 多人模式 ────────────────────────────────────────────────────────────
{
  const root = join(stage, "root");
  for (const name of ["alice", "bob", "carol"]) mkdirSync(join(root, name), { recursive: true });
  await mode.setInstanceMode("multi", root);
  const user = async (name: string, projectId: string) => {
    const row = await store.createUser({ name, role: "member", dirName: name, gitName: name, gitEmail: `${name}@x`, createdBy: null });
    await visibility.addProjectMember({ projectId, userId: row.id, role: "member", addedBy: row.id });
    return { id: row.id, headers: { authorization: `Bearer ${await store.resetUserKey(row.id)}` } };
  };
  const [alice, bob, carol] = [await user("alice", "p"), await user("bob", "p"), await user("carol", "p-other")];
  const shown = await upload("给大家看.txt", alice.headers);
  const secret = await upload("只跟 Bot 说.txt", alice.headers);
  const mine = await talkingBot("alice 的 Bot", [shown, secret], alice.headers);
  for (const file of [shown, secret]) await registerUpload(file.name, { ownerUserId: alice.id, taskId: mine.bot.taskId });
  const open = async (file: { name: string }, who: { headers: Headers }) => (await call(`/api/uploads/${encodeURIComponent(file.name)}`, "GET", who.headers)).status;
  assert.equal(await open(shown, bob), 404, "转交之前别人打不开");

  const sent = await mine.dispatch({ body: "照着改", attachments: [shown.path] });
  assert.equal(sent.status, 201, sent.text);
  const shared = String(sent.json.id);
  assert.deepEqual([await open(shown, alice), await open(shown, bob), await open(shown, carol)], [200, 200, 404]);
  assert.equal(await open(secret, bob), 404, "没转交的照旧");
  assert.deepEqual(await packed(shared, bob.id), [shown.name], "同项目的人接力也带得走");

  const stolen = await call("/api/tasks", "POST", bob.headers, { projectId: "p", title: "拿别人的", body: "x", attachments: [secret.path] });
  assert.equal(stolen.status, 201, stolen.text);
  assert.deepEqual(await taskUploadNames(String(stolen.json.id)), []);

  // alice 的任务在跑，谁都能跟它说话：它的凭证带着 alice 的身份，但只交得出这条任务手里的。
  const agent = { kind: "agent", userId: alice.id, role: "member", taskId: shared, name: "agent" } as const;
  assert.deepEqual(await handableUploads(agent, [shown.path, secret.path]), [shown.name]);
  // 真拿它的凭证走一遍：owner 刚传、还没归属的那份最容易漏 —— 引用不给记，归属也不能改给它。
  const loose = await upload("alice 刚传的.txt", alice.headers);
  await db.update(tasks).set({ status: "running", activeTurnToken: "turn-shared" }).where(eq(tasks.id, shared));
  const as = { "x-navi-source-task-id": shared, "x-navi-turn-token": "turn-shared" };
  const own = await upload("智能体自己传的.txt", as);
  assert.deepEqual((await taskUploadNames(shared)).sort(), [shown.name, own.name].sort(), "它传的当场归它那条任务");
  const paths = [shown.path, secret.path, loose.path, own.path];
  const allowed = [shown.name, own.name].sort();
  const child = await call("/api/tasks", "POST", as, { projectId: "p", title: "子任务", body: "看", attachments: paths });
  assert.equal(child.status, 201, child.text);
  assert.deepEqual((await taskUploadNames(String(child.json.id))).sort(), allowed, "建任务");
  const target = async (id: string, more: Record<string, unknown> = {}) => db.insert(tasks).values({
    id, projectId: "p", title: id, body: "", mode: "single", agentType: "claude", status: "done", ownerUserId: alice.id, createdAt: at, updatedAt: at, ...more,
  } as never);
  await target("t-told");
  const told = await call("/api/tasks/t-told/reply", "POST", as, { text: "看", attachments: paths, sendAt: new Date(Date.now() + 3_600_000).toISOString() });
  assert.equal(told.status, 202, told.text);
  assert.deepEqual((await taskUploadNames("t-told")).sort(), allowed, "回复");
  await target("t-asked", { status: "paused" });
  await db.insert(queueItems).values({ taskId: "t-asked", queueId: "q", position: 5, createdAt: at } as never); // 前面的还在跑，答复只排着
  await setTaskQuestion({ taskId: "t-asked", question: "哪份？" });
  await db.update(tasks).set({ status: "paused" }).where(eq(tasks.id, "t-asked"));
  const answered = await call("/api/tasks/t-asked/answer", "POST", as, { answer: "看", attachments: paths, questionOccurrence: questionOccurrenceOf(await taskRow("t-asked")) });
  assert.equal(answered.status, 200, answered.text);
  assert.deepEqual((await taskUploadNames("t-asked")).sort(), allowed, "代答");
  assert.deepEqual([await open(loose, alice), await open(loose, bob), await open(own, bob)], [200, 404, 200]);

  // 人自己交刚传的那份照旧归过去。
  const byAlice = await call("/api/tasks", "POST", alice.headers, { projectId: "p", title: "alice 自己建", body: "看", attachments: [loose.path] });
  assert.deepEqual(await taskUploadNames(String(byAlice.json.id)), [loose.name]);
  assert.equal(await open(loose, bob), 200);
  assert.deepEqual(await handableUploads(SINGLE_ACTOR, [shown.path, secret.path]), [], "接力代理没有本机身份");
}

console.log("upload handover ok");
await new Promise((resolve) => setTimeout(resolve, 100));
await releaseTmpDb();
rmSync(stage, { recursive: true, force: true });
process.exit(0);
