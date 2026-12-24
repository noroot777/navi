// 用户在 Bot 对话里发的图片和文件，Bot 要读得到（bot/files.ts）。
//
// 上传目录对 Bot 拒读，所以钉的是「它手边有一份、交给它的话里写的是那一份」：
//   ① 上传 → 回复 → 起跑（真 HTTP 路由、假 CLI）：CLI 收到的路径在家目录里、内容一致；对话记录里仍是上传目录的路径；
//   ② 插进正在跑的那一轮（原生引导）同样；
//   ③ 新起的上下文里，较早消息带的附件也换成手边那一份；
//   ④ 以前发过的附件一并补上：先前挂在别的任务上的、没有登记的也算；`attachments` 被占名、没放成（以前的、刚发的）都不会从此不补；
//   ⑤ 别的任务的附件只在话里提到：不拷、不换；普通任务的话一个字不改；
//   ⑥ 多人模式：别人的私有附件写进请求也拿不到，主人自己挂在别处的那份拿得到、重建上下文时照样；派活的正文探不出
//      别人有没有某个文件；
//      Bot 在家目录里摆同名假文件（连同软链接）也骗不来读不到的原件；
//   ⑦ `attachments` 被换成软链接：不照着写出去；原文件没了：路径不换；名字只是开头一样的不换；
//   ⑧ Bot 写给别的任务的（派活的正文、代答）：手边那一份的路径换回上传目录的，后面紧跟着说明文字也认得出。
//
// 跑法（自带临时库）：
//   npm -w server run test:bot-files
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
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
const { projects, scheduledMessages, sessions, tasks, uploads } = await import("../src/db/schema.js");
const { eq } = await import("drizzle-orm");
const mode = await import("../src/auth/mode.js");
const store = await import("../src/auth/store.js");
const { Hono } = await import("hono");
const { authGate } = await import("../src/auth/middleware.js");
const { UPLOADS_DIR } = await import("../src/paths.js");
const { botFilesDir, toUploadPaths, withBotFiles } = await import("../src/bot/files.js");
const { scanUploadNames } = await import("../src/handoff-uploads.js");
const { botById } = await import("../src/bot/registry.js");
const { botTurnFrame } = await import("../src/bot/turn.js");
const { pendingMessageRow } = await import("../src/pending-messages.js");
const { questionOccurrenceOf } = await import("../src/task-wait-ownership.js");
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

// ── ④ 以前发过的一并补上 ──────────────────────────────────────────────────
/** 一个对话里已经有一句「用户带着这几份附件」的 Bot，还没放过任何文件（刚升级上来的样子）。 */
const botWithPast = async (name: string, paths: string[]) => {
  const past = await makeBot(name);
  const sessionId = `s-${past.id}`;
  await db.insert(sessions).values({ id: sessionId, taskId: past.taskId, role: "single", agentType: "claude", executor: "claude", startedAt: at } as never);
  const file = sessionTranscriptPath(past.taskId, sessionId);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `\x1e${JSON.stringify({ t: "user", agent: "claude", text: `以前发的${attachmentsPrompt(paths)}`, at, turnStartedAt: at })}\n`);
  return past;
};
const elsewhere = await upload("别处用过.png", "elsewhere");
await registerUpload(elsewhere.name, { taskId: "t-other" });
{
  // 归属挂在别的任务上的、压根没有登记行的，都是用户亲手发给它的。
  const unlisted = "AAAAAAAAAAAA-没登记.txt";
  writeFileSync(join(UPLOADS_DIR, unlisted), "unlisted");
  const past = await botWithPast("存量", [elsewhere.path, join(UPLOADS_DIR, unlisted)]);
  // 名字先被占了：挪开，照补。
  const outside = join(stage, "taken");
  mkdirSync(outside);
  symlinkSync(outside, botFilesDir(past), process.platform === "win32" ? "junction" : "dir");
  assert.equal(await withBotFiles(past.taskId, "再读一次刚才那张图"), "再读一次刚才那张图");
  assert.equal(readFileSync(join(botFilesDir(past), elsewhere.name), "utf8"), "elsewhere");
  assert.equal(readFileSync(join(botFilesDir(past), unlisted), "utf8"), "unlisted");
  assert.deepEqual(readdirSync(outside), []);
  assert.deepEqual(readdirSync(botFilesDir(past)).filter((name) => name.endsWith(".part")), [], "不留半截");
  // 重建上下文：那一句带的附件换成手边的，手边那份被删了也照样。
  rmSync(botFilesDir(past), { recursive: true });
  const frame = await botTurnFrame(past, "codex", { fresh: true, sessionId: "s-rebuild", turnToken: "tok2" });
  assert.ok(frame.history.includes(join(botFilesDir(past), elsewhere.name)) && !frame.history.includes(UPLOADS_DIR), frame.history);
  assert.ok(existsSync(join(botFilesDir(past), elsewhere.name)));
}
if (process.platform !== "win32" && process.getuid?.() !== 0) {
  // 这一次写不进去：不拦这一轮，也不当成补过了。
  const past = await botWithPast("写不进去", [elsewhere.path]);
  chmodSync(past.homeDir, 0o500);
  assert.equal(await withBotFiles(past.taskId, "在吗"), "在吗");
  chmodSync(past.homeDir, 0o700);
  assert.equal(existsSync(botFilesDir(past)), false);
  await withBotFiles(past.taskId, "在吗");
  assert.ok(existsSync(join(botFilesDir(past), elsewhere.name)), "下一轮补上");

  // 以前的都补齐了，新发的这一份没放成：接着聊（不再带附件）也补得上。
  const next = await upload("新的.txt", "next");
  chmodSync(botFilesDir(past), 0o500);
  const missed = await withBotFiles(past.taskId, `看${attachmentsPrompt([next.path])}`, [next.path]);
  assert.ok(missed.includes(next.path), "没放成就不换");
  chmodSync(botFilesDir(past), 0o700);
  await withBotFiles(past.taskId, "继续看上一份");
  assert.equal(readFileSync(join(botFilesDir(past), next.name), "utf8"), "next");
}

// ── ⑤ 别的任务的附件、普通任务 ────────────────────────────────────────────
{
  const foreign = await upload("别处.txt", "secret");
  await registerUpload(foreign.name, { taskId: "t-other" });
  const said = `看看 ${foreign.path}`;
  assert.equal(await withBotFiles(bot.taskId, said), said, "话里提到的别的上传文件不动");
  assert.equal(existsSync(near(foreign.name)), false);
  writeFileSync(near(foreign.name), "假的");
  assert.equal(await withBotFiles(bot.taskId, said), said, "手边有同名文件不算发给过它");
  rmSync(near(foreign.name));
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

  const longer = `${shot.path}.bak`;
  assert.equal(await withBotFiles(bot.taskId, `${shot.path}\n${longer}`), `${near(shot.name)}\n${longer}`, "名字只是开头一样的不换");
}

// ── ⑧ 写给别的任务的 ──────────────────────────────────────────────────────
{
  const body = `按这张图修：\n- ${near(shot.name)}\n- ${near("没有这个.png")}`;
  assert.equal(await toUploadPaths(bot, body), `按这张图修：\n- ${shot.path}\n- ${near("没有这个.png")}`);

  // 路径后面紧跟着说明、句号：照样认得出是哪个文件。
  for (const [after, gap] of [["修改", " "], ["里的按钮。", " "], [".", " "], ["_这张", " "], ["。a.txt", ""], [" 修改", ""]]) {
    const out = await toUploadPaths(bot, `根据${near(shot.name)}${after}`);
    assert.equal(out, `根据${shot.path}${gap}${after}`);
    assert.deepEqual([...scanUploadNames(out)], [shot.name], "接力打包按整截名字找得到它");
    assert.equal(await withBotFiles(bot.taskId, `根据${shot.path}${after}`), `根据${near(shot.name)}${gap}${after}`);
  }
  assert.equal(await toUploadPaths(bot, `${near(shot.name)}.bak`), `${near(shot.name)}.bak`);

  // 代答走真路由，以 Bot 的回合凭证：记下来、送过去的都是上传目录的路径。
  const asking = { id: "t-ask", projectId: "p", title: "要截图", body: "", status: "paused", mode: "single", agentType: "claude",
    question: "截图发我", dispatchedBy: bot.taskId, createdAt: at, updatedAt: at };
  await db.insert(tasks).values(asking as never);
  const row = (await db.select().from(tasks).where(eq(tasks.id, asking.id)))[0]!;
  await db.update(tasks).set({ status: "running", activeTurnToken: "turn-answer" }).where(eq(tasks.id, bot.taskId));
  const answered = await call(`/api/tasks/${asking.id}/answer`, "POST",
    { answer: `用户发的截图：${near(shot.name)}照着改`, questionOccurrence: questionOccurrenceOf(row) },
    { "x-navi-source-task-id": bot.taskId, "x-navi-turn-token": "turn-answer" }) as unknown as { record: { answer: string; reply: string } };
  assert.equal(answered.record.answer, `用户发的截图：${shot.path} 照着改`);
  assert.ok(!answered.record.reply.includes(dir), answered.record.reply);
  await waitFor("提问的任务收到答复", () => readFileSync(inputLog, "utf8").includes(`用户发的截图：${shot.path} 照着改`));
  await waitFor("它收口", () => !runs.isRunning(asking.id) && !runs.isTurnClaimed(asking.id));
  await db.update(tasks).set({ status: "done", activeTurnToken: null }).where(eq(tasks.id, bot.taskId));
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
  await db.update(uploads).set({ taskId: "t-alice" }).where(eq(uploads.file, own.name));
  const text = await withBotFiles(mine.taskId, attachmentsPrompt([theirs.path, own.path]), [theirs.path, own.path]);
  assert.ok(text.includes(theirs.path) && !existsSync(join(botFilesDir(mine), theirs.name)), "别人的私有附件拿不到");
  assert.equal(readFileSync(join(botFilesDir(mine), own.name), "utf8"), "mine", "主人自己挂在别处的那份拿得到");
  assert.deepEqual(await taskUploadNames(mine.taskId), [], "归属一条都没动");
  assert.ok((await withBotFiles(mine.taskId, own.path)).includes(botFilesDir(mine)), "之后重建、重试时不再带着附件清单，也还认得");
  // 家目录归 Bot 写：同名假文件 + 软链接，挪开软链接时不能顺手把真的拷进来。
  const mineDir = botFilesDir(mine);
  const decoy = join(mine.homeDir, "decoy");
  mkdirSync(decoy);
  writeFileSync(join(decoy, theirs.name), "");
  rmSync(mineDir, { recursive: true });
  symlinkSync(decoy, mineDir, process.platform === "win32" ? "junction" : "dir");
  const lure = await withBotFiles(mine.taskId, `${theirs.path}\n${own.path}`);
  assert.ok(lure.includes(theirs.path) && lure.includes(join(mineDir, own.name)), lure);
  assert.deepEqual(readdirSync(mineDir), [own.name], "只有发给它的那一份");
  const guess = [theirs.name, "ZZZZZZZZZZZZ-没有.txt"].map((name) => join(botFilesDir(mine), name)).join("\n");
  assert.equal(await toUploadPaths(mine, guess), guess, "别人有的和谁都没有的一个样");
}

console.log("bot files ok");
await settleFakeClaudes(stage);
// 任务动作推送攒 30ms 一批（task-actions-feed.ts），等它落完再关库。
await new Promise((resolve) => setTimeout(resolve, 100));
await releaseTmpDb();
rmSync(stage, { recursive: true, force: true });
process.exit(0);
