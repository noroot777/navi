// 用户在 Bot 对话里发的图片和文件，Bot 要读得到（bot/files.ts）。
//
// 上传目录对 Bot 拒读，所以钉的是「它手边有一份、交给它的话里写的是那一份」：
//   ① 上传 → 回复 → 起跑（真 HTTP 路由、假 CLI）：CLI 收到的路径在家目录里、内容一致；对话记录里仍是上传目录的路径；
//   ② 插进正在跑的那一轮（原生引导）同样；
//   ③ 新起的上下文里，较早消息带的附件也换成手边那一份；
//   ④ 升级前发过的附件头一回一并补上；
//   ⑤ 别的任务的附件只在话里提到：不拷、不换；普通任务的话一个字不改；
//   ⑥ 多人模式：别人的私有附件写进请求也拿不到，主人自己挂在别处的那份拿得到；
//   ⑦ `attachments` 被换成软链接：不照着写出去；原文件没了：路径不换；
//   ⑧ 派活的正文里，手边那一份的路径换回上传目录的。
//
// 跑法（自带临时库）：
//   npm -w server run test:bot-files
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { requireTmpDb, releaseTmpDb } from "./tmp-db.js";
import { installFakeClaude, settleFakeClaudes } from "./scheduled-messages-fixture.js";

const stage = mkdtempSync(join(tmpdir(), "navi-bot-files-"));
process.env.NAVI_DB ||= join(stage, "bot-files.db");
process.env.NAVI_BOTS_DIR = join(stage, "bots");
process.env.NAVI_UPLOADS_DIR = join(stage, "uploads");
requireTmpDb("test-bot-files");
const fakeBin = installFakeClaude(stage);
process.env.PATH = `${fakeBin}${delimiter}${process.env.PATH ?? ""}`;
process.env.NAVI_TEST_AGENT_BIN = fakeBin;
const inputLog = join(stage, "input.log");
process.env.NAVI_TEST_LEAD_LOG = inputLog;

const { db, ensureSchema } = await import("../src/db/index.js");
const { projects, scheduledMessages, sessions, tasks } = await import("../src/db/schema.js");
const { eq } = await import("drizzle-orm");
const mode = await import("../src/auth/mode.js");
const store = await import("../src/auth/store.js");
const { Hono } = await import("hono");
const { authGate } = await import("../src/auth/middleware.js");
const { UPLOADS_DIR } = await import("../src/paths.js");
const { botFilesDir, toUploadPaths, withBotFiles } = await import("../src/bot/files.js");
const { botById } = await import("../src/bot/registry.js");
const { botTurnFrame } = await import("../src/bot/turn.js");
const { pendingMessageRow } = await import("../src/pending-messages.js");
const { registerUpload, taskUploadNames } = await import("../src/uploads.js");
const { steerQueuedMessage } = await import("../src/task-steer.js");
const { sessionTranscriptPath } = await import("../src/transcript.js");
const { attachmentsPrompt } = await import("../src/util.js");
const runs = await import("../src/runs.js");
const { api } = await import("../src/routes.js");

await ensureSchema();
await mode.setInstanceMode("single", stage);
assert.equal(UPLOADS_DIR, join(stage, "uploads"));

const at = new Date().toISOString();
mkdirSync(join(stage, "repo"), { recursive: true });
await db.insert(projects).values({ id: "p", name: "p", repoPath: join(stage, "repo"), apiKeys: null, workflowId: null, createdAt: at } as never);
await db.insert(tasks).values({ id: "t-other", projectId: "p", title: "别的任务", body: "", status: "done", createdAt: at, updatedAt: at } as never);

const app = new Hono();
app.use("*", authGate());
app.route("/api", api);
const call = async (path: string, method: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await app.fetch(new Request(`http://127.0.0.1:4317${path}`, {
    method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  }));
  const text = await res.text();
  assert.ok(res.status < 300, `${method} ${path} ${res.status} ${text}`);
  return JSON.parse(text) as Record<string, string>;
};
const upload = async (name: string, content: string, headers: Record<string, string> = {}) => {
  const saved = await call("/api/uploads", "POST", { name, dataUrl: `data:application/octet-stream;base64,${Buffer.from(content).toString("base64")}` }, headers);
  return { path: saved.path!, name: saved.id! };
};
const waitFor = async (what: string, ready: () => boolean | Promise<boolean>) => {
  for (const end = Date.now() + 30_000; Date.now() < end;) {
    if (await ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`等不到：${what}`);
};
const makeBot = async (name: string, headers: Record<string, string> = {}) => {
  const made = await call("/api/bots", "POST", { name, executor: { agentType: "claude" } }, headers);
  return (await botById(made.id!))!;
};

const bot = await makeBot("小助手");
const dir = botFilesDir(bot);
const near = (name: string) => join(dir, name);

// ── ① 上传 → 回复 → 起跑 ────────────────────────────────────────────────
const shot = await upload("截图 1.png", "图的字节");
{
  await call(`/api/tasks/${bot.taskId}/reply`, "POST", { text: "读取图片中的文字", attachments: [shot.path] });
  await waitFor("假 CLI 收到这一句", () => existsSync(inputLog) && readFileSync(inputLog, "utf8").includes("读取图片中的文字"));
  const input = readFileSync(inputLog, "utf8");
  assert.ok(input.includes(near(shot.name)), `CLI 收到的是手边那一份：${input}`);
  assert.ok(!input.includes(shot.path), "不再让它去读拒读的上传目录");
  assert.equal(readFileSync(near(shot.name), "utf8"), "图的字节");
  await waitFor("这一轮收口", async () => (await db.select().from(tasks).where(eq(tasks.id, bot.taskId)))[0]!.status === "done" && !runs.isRunning(bot.taskId));
  const [session] = await db.select().from(sessions).where(eq(sessions.taskId, bot.taskId));
  const record = readFileSync(sessionTranscriptPath(bot.taskId, session!.id), "utf8");
  assert.ok(record.includes(shot.path) && !record.includes(dir), "对话记录仍是上传目录的路径，界面靠它认附件");
}

// ── ② 插进正在跑的那一轮 ──────────────────────────────────────────────────
{
  const late = await upload("报告.pdf", "pdf");
  await waitFor("回合锁放开", () => !runs.isTurnClaimed(bot.taskId));
  await db.update(tasks).set({ status: "running", activeTurnToken: "turn-steer" }).where(eq(tasks.id, bot.taskId));
  const message = pendingMessageRow({ taskId: bot.taskId, text: "再看这份", mode: "queued", attachments: [late.path] });
  await db.insert(scheduledMessages).values(message);
  let sent = "";
  let recorded = "";
  const handle = { kill: () => {}, steer: async (prepare: () => unknown) => { sent = String(await prepare()); } };
  runs.trackRun(bot.taskId, handle as never);
  runs.bindNativeSteer(bot.taskId, handle as never, {
    agentType: "claude", prepare: (text: string) => text, record: (text: string) => { recorded = text; },
  } as never);
  const outcome = await steerQueuedMessage(message.id);
  runs.untrackRun(bot.taskId, handle as never);
  await db.update(tasks).set({ status: "done", activeTurnToken: null }).where(eq(tasks.id, bot.taskId));
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  assert.ok(sent.includes(near(late.name)) && !sent.includes(late.path), `插进去的也是手边那一份：${sent}`);
  assert.equal(readFileSync(near(late.name), "utf8"), "pdf");
  assert.ok(recorded.includes(late.path) && !recorded.includes(dir), "记录里照旧");
}

// ── ③ 新起的上下文 ────────────────────────────────────────────────────────
{
  const frame = await botTurnFrame(bot, "claude", { fresh: true, sessionId: "s-fresh", turnToken: "tok" });
  assert.ok(frame.history.includes(near(shot.name)) && !frame.history.includes(UPLOADS_DIR), frame.history);
  assert.ok(frame.brief.includes(dir), "设定里说清文件在哪，续上的旧会话按文件名找得到");
}

// ── ④ 升级前发过的一并补上 ────────────────────────────────────────────────
{
  rmSync(dir, { recursive: true });
  assert.equal(await withBotFiles(bot.taskId, "再读一次刚才那张图"), "再读一次刚才那张图");
  assert.equal(readFileSync(near(shot.name), "utf8"), "图的字节");
}

// ── ⑤ 别的任务的附件、普通任务 ────────────────────────────────────────────
{
  const foreign = await upload("别处.txt", "secret");
  await registerUpload(foreign.name, { taskId: "t-other" });
  const said = `看看 ${foreign.path}`;
  assert.equal(await withBotFiles(bot.taskId, said), said, "话里提到的别的上传文件不动");
  assert.equal(existsSync(near(foreign.name)), false);
  const plain = `看图${attachmentsPrompt([shot.path])}`;
  assert.equal(await withBotFiles("t-other", plain, [shot.path]), plain, "普通任务照旧读上传目录");
}

// ── ⑦ 软链接、原文件没了 ──────────────────────────────────────────────────
{
  const outside = join(stage, "outside");
  mkdirSync(outside);
  rmSync(dir, { recursive: true });
  symlinkSync(outside, dir, process.platform === "win32" ? "junction" : "dir");
  const text = await withBotFiles(bot.taskId, `看图${attachmentsPrompt([shot.path])}`, [shot.path]);
  assert.ok(text.includes(near(shot.name)));
  assert.deepEqual(readdirSync(outside), [], "不照着软链接写到家目录外面");
  assert.ok(lstatSync(dir).isDirectory() && existsSync(near(shot.name)));

  const gone = await upload("没了.txt", "x");
  await registerUpload(gone.name, { taskId: bot.taskId });
  rmSync(gone.path);
  assert.equal(await withBotFiles(bot.taskId, gone.path), gone.path, "放不过去就不换，不指一个不存在的地方");
}

// ── ⑧ 派活的正文 ──────────────────────────────────────────────────────────
{
  const body = `按这张图修：\n- ${near(shot.name)}\n- ${near("没有这个.png")}`;
  assert.equal(await toUploadPaths(bot, body), `按这张图修：\n- ${shot.path}\n- ${near("没有这个.png")}`);
}

// ── ⑥ 多人模式 ────────────────────────────────────────────────────────────
{
  const root = join(stage, "root");
  for (const name of ["alice", "bob"]) mkdirSync(join(root, name), { recursive: true });
  await mode.setInstanceMode("multi", root);
  const user = async (name: string) => {
    const row = await store.createUser({ name, role: "member", dirName: name, gitName: name, gitEmail: `${name}@x`, createdBy: null });
    return { authorization: `Bearer ${await store.resetUserKey(row.id)}` };
  };
  const [alice, bob] = [await user("alice"), await user("bob")];
  const mine = await makeBot("alice 的 Bot", alice);
  const theirs = await upload("bob 的.txt", "private", bob);
  const own = await upload("alice 的.txt", "mine", alice);
  await db.insert(tasks).values({ id: "t-alice", projectId: "p", title: "x", body: "", status: "done", createdAt: at, updatedAt: at } as never);
  const { uploads } = await import("../src/db/schema.js");
  await db.update(uploads).set({ taskId: "t-alice" }).where(eq(uploads.file, own.name));
  const text = await withBotFiles(mine.taskId, attachmentsPrompt([theirs.path, own.path]), [theirs.path, own.path]);
  assert.ok(text.includes(theirs.path) && !existsSync(join(botFilesDir(mine), theirs.name)), "别人的私有附件拿不到");
  assert.equal(readFileSync(join(botFilesDir(mine), own.name), "utf8"), "mine", "主人自己挂在别处的那份拿得到");
  assert.deepEqual(await taskUploadNames(mine.taskId), [], "归属一条都没动");
}

console.log("bot files ok");
await settleFakeClaudes(stage);
// 任务动作推送攒 30ms 一批（task-actions-feed.ts），等它落完再关库。
await new Promise((resolve) => setTimeout(resolve, 100));
await releaseTmpDb();
rmSync(stage, { recursive: true, force: true });
process.exit(0);
