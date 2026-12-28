// 用户在 Bot 对话里发的图片和文件，Bot 要读得到（bot/files.ts）。
//
// 上传目录对 Bot 整片拒读，发给它的逐份开口；一份文件从头到尾只有一个路径。钉的是：
//   ① 上传 → 回复 → 起跑（真 HTTP 路由、假 CLI）：CLI 收到的、记录里的都是上传目录的原路径，那一轮的启动参数给它开了口；
//      三家执行器的规则都只开那一份，上传目录照样拒；
//   ② 续聊、换执行器重建上下文：以前发过的照样开着，先前挂在别的任务上的、没有登记的也算；
//   ③ 正文里顺口写到的、系统代写的、Bot 自己说的都不算；不在上传目录里的、软链接、已经没了的不开；
//   ④ 太多时留最近的；
//   ⑤ 正在跑的那一轮读不到新附件：Bot 对话里带附件的话不走原生引导，不带的、普通任务的照旧；
//   ⑥ 多人模式：别人的私有附件写进请求也不开，主人自己挂在别处的开。
//
// 跑法（自带临时库）：
//   npm -w server run test:bot-files
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
const argvLog = join(stage, "argv.log");
const fakeCli = join(fakeBin, "fake-claude.js");
writeFileSync(fakeCli, `require("fs").appendFileSync(${JSON.stringify(argvLog)}, process.argv.join("\\n"));\n${readFileSync(fakeCli, "utf8")}`);
process.env.NAVI_TEST_LEAD_LOG = inputLog;

const { db, ensureSchema } = await import("../src/db/index.js");
const { projects, sessions, tasks, uploads } = await import("../src/db/schema.js");
const { eq } = await import("drizzle-orm");
const mode = await import("../src/auth/mode.js");
const store = await import("../src/auth/store.js");
const { Hono } = await import("hono");
const { authGate } = await import("../src/auth/middleware.js");
const { UPLOADS_DIR } = await import("../src/paths.js");
const { BOT_FILES_CHARS, botAttachments } = await import("../src/bot/files.js");
const { plannedHere, surveyedHere } = await import("./surveyed-here.js");
const { agyConfinedSettings } = await import("../src/executors/agy-confine.js");
const { claudeConfinedSettings } = await import("../src/executors/write-confine.js");
const { botById } = await import("../src/bot/registry.js");
const { botTurnFrame } = await import("../src/bot/turn.js");
const { pendingMessageRow } = await import("../src/pending-messages.js");
const { registerUpload } = await import("../src/uploads.js");
const { nativeMessageCanSteer } = await import("../src/task-steer-gate.js");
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
type Bot = typeof bot;
let turns = 0;
/** 这一轮起跑时给上传目录里的哪几份开了口。 */
const opened = async (who: Bot, turn: { fresh?: boolean; agent?: "claude" | "codex"; attachments?: string[] } = {}) => {
  const frame = await botTurnFrame(who, turn.agent ?? "claude", { fresh: turn.fresh ?? false, sessionId: `s-turn-${++turns}`, turnToken: `tok-${turns}`, attachments: turn.attachments });
  assert.ok(frame.confine.hiddenPaths.includes(UPLOADS_DIR), "上传目录本身照样拒读");
  return { frame, files: frame.confine.readFiles!.filter((path) => path.startsWith(UPLOADS_DIR)) };
};
/** 一个对话里已经有这几句话的 Bot。 */
const botWithPast = async (name: string, lines: (string | { text: string; by?: "system" })[]) => {
  const past = await makeBot(name);
  const sessionId = `s-${past.id}`;
  await db.insert(sessions).values({ id: sessionId, taskId: past.taskId, role: "single", agentType: "claude", executor: "claude", startedAt: at } as never);
  const file = sessionTranscriptPath(past.taskId, sessionId);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.map((line) => typeof line === "string" ? line : `\x1e${JSON.stringify({ t: "user", agent: "claude", at, turnStartedAt: at, ...line })}\n`).join(""));
  return past;
};
const said = (paths: string[]) => ({ text: `看看${attachmentsPrompt(paths)}` });

// ── ① 上传 → 回复 → 起跑 ────────────────────────────────────────────────
const shot = await upload("截图 1.png", "图的字节");
{
  await call(`/api/tasks/${bot.taskId}/reply`, "POST", { text: "读取图片中的文字", attachments: [shot.path] });
  await waitFor("假 CLI 收到这一句", () => existsSync(inputLog) && readFileSync(inputLog, "utf8").includes("读取图片中的文字"));
  assert.ok(readFileSync(inputLog, "utf8").includes(shot.path), "CLI 收到的就是上传目录的原路径");
  await waitFor("启动参数落盘", () => existsSync(argvLog) && readFileSync(argvLog, "utf8").includes(`Read(/${shot.path})`));
  await waitFor("这一轮收口", async () => (await db.select().from(tasks).where(eq(tasks.id, bot.taskId)))[0]!.status === "done" && !runs.isRunning(bot.taskId));
  const [session] = await db.select().from(sessions).where(eq(sessions.taskId, bot.taskId));
  assert.ok(readFileSync(sessionTranscriptPath(bot.taskId, session!.id), "utf8").includes(shot.path), "记录里也是");

  const { frame, files } = await opened(bot);
  assert.deepEqual(files, [shot.path], "接着聊，不再带附件，也还开着");
  const claude = claudeConfinedSettings(frame.confine) as { permissions: { allow: string[] }; sandbox: { filesystem: { denyRead: string[]; allowRead: string[] } } };
  assert.ok(claude.permissions.allow.includes(`Read(/${shot.path})`) && !claude.permissions.allow.some((rule) => rule.includes(`${UPLOADS_DIR}/**`)));
  assert.ok(claude.sandbox.filesystem.allowRead.includes(shot.path) && claude.sandbox.filesystem.denyRead.includes(UPLOADS_DIR));
  const codex = plannedHere(frame.confine, "darwin").codex.permissions.filesystem;
  assert.deepEqual([shot.path, UPLOADS_DIR].map((path) => codex[realpathSync(path)]), ["read", "none"]);
}
{
  // agy 不肯在临时目录里跑，这里只看规则怎么写，给一份不在临时目录里的范围。
  const box = surveyedHere({ writeRoot: "/opt/navi-x/bots/b", protectedPaths: [], hiddenPaths: ["/opt/navi-x/uploads"], readFiles: ["/opt/navi-x/uploads/a.png"] });
  const { settings, scope } = agyConfinedSettings(box, { env: { HOME: "/opt/nobody", TMPDIR: "/tmp" }, navi: true, geminiDir: "/opt/navi-x/bots/.agy/b/chat" });
  const rules = settings.permissions as { allow: string[]; deny: string[] };
  assert.ok(rules.allow.includes("read_file(/opt/navi-x/uploads/a.png)") && scope.open.includes("/opt/navi-x/uploads/a.png"));
  assert.ok(!rules.deny.includes("read_file(/opt/navi-x/uploads)"), "agy 拒压过放行：包着开口的那片本来就看不见，不写");
  assert.ok(rules.deny.includes("write_file(/opt/navi-x/uploads/a.png)"));
}

// ── ② 以前发过的 ──────────────────────────────────────────────────────────
const elsewhere = await upload("别处用过.png", "elsewhere");
await registerUpload(elsewhere.name, { taskId: "t-other" });
{
  const unlisted = join(UPLOADS_DIR, "AAAAAAAAAAAA-没登记.txt");
  writeFileSync(unlisted, "unlisted");
  const past = await botWithPast("存量", [said([elsewhere.path, unlisted])]);
  const now = await upload("刚发的.txt", "now");
  const rebuilt = await opened(past, { fresh: true, agent: "codex", attachments: [now.path] });
  assert.deepEqual(rebuilt.files, [now.path, unlisted, elsewhere.path], "刚发的和以前的都在，新的在前");
  assert.ok(rebuilt.frame.history.includes(elsewhere.path), "交过去的记录里写的就是开了口的那个路径");
}

// ── ③ 不算「发给它的」──────────────────────────────────────────────────────
{
  const foreign = await upload("别处.txt", "secret");
  const gone = await upload("没了.txt", "x");
  rmSync(gone.path);
  const outside = join(stage, "outside.txt");
  writeFileSync(outside, "outside");
  const link = join(UPLOADS_DIR, "BBBBBBBBBBBB-link.txt");
  if (process.platform !== "win32") symlinkSync(outside, link);
  const past = await botWithPast("不该开的", [
    { text: `看看 ${foreign.path}` },
    { ...said([foreign.path]), by: "system" },
    `我看了${attachmentsPrompt([foreign.path])}\n`,
    said([gone.path, outside, link, UPLOADS_DIR, `${UPLOADS_DIR}/../bot-files.db`]),
  ]);
  assert.deepEqual((await opened(past)).files, []);
  assert.deepEqual((await botAttachments(past, [], [foreign.path])), [foreign.path], "真发给它就开");
}

// ── ④ 太多时留最近的 ──────────────────────────────────────────────────────
{
  const many = Array.from({ length: 300 }, (_, index) => join(UPLOADS_DIR, `CCCCCCCCCC${String(index).padStart(3, "0")}-x.txt`));
  for (const path of many) writeFileSync(path, "");
  const { files } = await opened(await botWithPast("很多", many.map((path) => said([path]))), { attachments: [shot.path] });
  assert.ok(files.length > 10 && files.length < many.length && files.join("").length <= BOT_FILES_CHARS, String(files.length));
  assert.deepEqual(files, [shot.path, ...many.reverse()].slice(0, files.length));
}

// ── ⑤ 插进正在跑的那一轮 ──────────────────────────────────────────────────
{
  const queued = (taskId: string, attachments: string[]) => pendingMessageRow({ taskId, text: "再看这份", mode: "queued", attachments }) as never;
  for (const agent of ["claude", "codex"] as const) {
    assert.equal(nativeMessageCanSteer(queued(bot.taskId, [shot.path]), agent), false, "新起一轮才读得到");
    assert.equal(nativeMessageCanSteer(queued(bot.taskId, []), agent), true);
    assert.equal(nativeMessageCanSteer(queued("t-other", [shot.path]), agent), true, "普通任务照旧");
  }
}

{
  // 走真路由：正在跑的那一轮（假 CLI 认得那句话，一直不收口）切断，附件交给新的一轮，那一轮照样按对话收口。
  const late = await upload("插话.txt", "late");
  await waitFor("回合锁放开", () => !runs.isTurnClaimed(bot.taskId));
  await call(`/api/tasks/${bot.taskId}/reply`, "POST", { text: "保持运行等待引导" });
  await waitFor("这一轮在跑", () => readFileSync(inputLog, "utf8").includes("保持运行等待引导"));
  const { message } = await call(`/api/tasks/${bot.taskId}/reply`, "POST", { text: "先看这份", attachments: [late.path] }) as unknown as { message: { id: string } };
  await call(`/api/scheduled-messages/${message.id}/steer`, "POST", {});
  await waitFor("新的一轮收到附件，也开了口", () => readFileSync(inputLog, "utf8").includes(late.path) && readFileSync(argvLog, "utf8").includes(`Read(/${late.path})`));
  await waitFor("收口", () => !runs.isRunning(bot.taskId) && !runs.isTurnClaimed(bot.taskId));
  assert.equal((await db.select().from(tasks).where(eq(tasks.id, bot.taskId)))[0]!.status, "done", "插话之后不当成没交卷");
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
  assert.deepEqual((await opened(mine, { attachments: [theirs.path, own.path] })).files, [own.path], "主人自己读得到的才开");
}

console.log("bot files ok");
await settleFakeClaudes(stage);
// 任务动作推送攒 30ms 一批（task-actions-feed.ts），等它落完再关库。
await new Promise((resolve) => setTimeout(resolve, 100));
await releaseTmpDb();
rmSync(stage, { recursive: true, force: true });
process.exit(0);
