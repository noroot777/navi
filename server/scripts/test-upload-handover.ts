// 一份附件交给另一条任务（uploads.ts handUploads / attachUploads、bot/files.ts botHandover）。
//
// 上传的文件只归一条任务，带着它去别的任务要另记一条引用：接力靠它认出要带走哪几份，多人模式靠它让那条任务里的人打得开。
// 钉的是：
//   ① Bot 派活：attachments 里的跟建任务同一笔交过去，说明紧贴在路径后面接力照样带走，原对话还有它；
//      正文写到了却没放进 attachments 的、不是用户发给它的，整条不建；
//   ② Bot 代答：同一套核对，退回的不认领那一问；交过去的跟认领同一笔；
//   ③ 用户拿已经归了别处的附件建任务、回复，新任务也有它；
//   ④ 接力移回时，交给过这条任务的那份算「本来就在它上面」；删任务连引用一起删；
//   ⑤ 多人模式：Bot 转交后同项目的人打得开、项目外的打不开；自己读不到的交不出去；任务的回合凭证只交得出自己手里的，
//      拿不走 owner 别处的私有附件；没有本机身份的（接力代理）一份都交不出去。
//
// 跑法（自带临时库）：
//   npm -w server run test:upload-handover
import "./isolated-data.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { requireTmpDb, releaseTmpDb } from "./tmp-db.js";

const stage = mkdtempSync(join(tmpdir(), "navi-upload-handover-"));
process.env.NAVI_DB = join(stage, "handover.db");
process.env.NAVI_BOTS_DIR = join(stage, "bots");
process.env.NAVI_RUNS_DIR = join(stage, "runs");
process.env.NAVI_UPLOADS_DIR = join(stage, "uploads");
requireTmpDb("test-upload-handover");

const { db, ensureSchema } = await import("../src/db/index.js");
const { projects, queueItems, sessions, tasks, uploadRefs } = await import("../src/db/schema.js");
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
  assert.deepEqual(await handableUploads(SINGLE_ACTOR, [shown.path, secret.path]), [], "接力代理没有本机身份");
}

console.log("upload handover ok");
await new Promise((resolve) => setTimeout(resolve, 100));
await releaseTmpDb();
rmSync(stage, { recursive: true, force: true });
process.exit(0);
