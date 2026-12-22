// Bot 的记忆（docs/bots.md §3）。
//
// 钉的是这几件事，HTTP 一律走真 Request 打进 `authGate → resourceGate → botWriteGate → personalWriteGate → 路由`：
//   ① 内容闸（纯函数）：60 字、单句；工作状态（提交号、任务 id、进度、临时安排）拦、真偏好放过；意思相近按词面
//      重合认出来，常见词不让两条不相干的话撞上；
//   ② 「记住」工具：只有 Bot 自己的对话有（普通任务 404，MCP 据此不注册）；新增 / 改写 / 删除；超长、工作状态
//      直接拒；意思相近（词面 + 近义两路）退回那几条，声明无关后才记（声明只对看过的那句话算数）；核对期间本子
//      被改了就按新的一版重查；近义核对没跑成不放行；满 40 条拒，提示先合并或删除；
//   ③ 溯源：每次改动记下引起它的会话、回合、那条记录的号和原话；每个回合「记住 / 改了 N 条」；改动发 bot.memory 事件；
//   ④ 历史与撤销：每次改动一条历史；撤销按历史倒回去（正文、状态、来源一起），之后又改过就拒（改走又改回同一句
//      也算改过）；撤销还能再撤回来，但每次改动只能撤一次、要再变回去撤最后那次，库里的正文、历史的「算不算数」、
//      那一轮的计数三者一致；新增被撤销不进归档；Bot 的凭证改不了历史、动不了用户那套接口；
//   ⑤ 用户手动增、改、删（不过工作状态那道闸，用户说了算）；
//   ⑥ 整理：只收合并 / 删除，逐条核对（编号、重复、字数、工作状态、一次最多四分之一），删的进归档；快满时自动跑；
//   ⑦ 注入：整本每轮都在 Bot 的消息开头（续上的会话也带），规矩只在新上下文讲；
//   ⑩ 升级：head 出现之前的老数据，加列时按历史重建版本关系（重建出来跟新数据原样一致）；老规矩留下的分叉
//      重建不了，那几条越过它的撤销明确拒，不会覆盖后来的改动；
//   ⑧ 删 Bot 连记忆和历史一起删；删之前进来、还在等模型的「记住」落库时拒，不留孤儿行；
//   ⑨ 不带工具的一次性调用（整理、近义核对）：claude / codex / agy 在起跑层关进沙箱、不注入 navi MCP，别的执行器拒跑。
//
// 跑法（自带临时库）：
//   npm -w server run test:bot-memory
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { requireTmpDb } from "./tmp-db.js";

const stage = mkdtempSync(join(tmpdir(), "navi-bot-memory-"));
process.env.NAVI_DB ||= join(stage, "bot-memory.db");
process.env.NAVI_BOTS_DIR = join(stage, "bots");
requireTmpDb("test-bot-memory");

const { db, dbClient, ensureSchema } = await import("../src/db/index.js");
const { addMemoryHeads, LEGACY_BROKEN } = await import("../src/db/bot-memory-heads.js");
const { botMemories, botMemoryChanges, projects, sessions, tasks } = await import("../src/db/schema.js");
const { eq } = await import("drizzle-orm");
const mode = await import("../src/auth/mode.js");
const { Hono } = await import("hono");
const { authGate } = await import("../src/auth/middleware.js");
const { resourceGate } = await import("../src/auth/resource-gate.js");
const { personalWriteGate } = await import("../src/auth/personal-gate.js");
const { botWriteGate } = await import("../src/bot/gate.js");
const { botTurnFrame } = await import("../src/bot/turn.js");
const { botById } = await import("../src/bot/registry.js");
const { bus } = await import("../src/bus.js");
const { BOTS_DIR, RUNS_DIR } = await import("../src/paths.js");
const rules = await import("../src/bot/memory-rules.js");
const shared = await import("@navi/shared/bot-memory");
const tidy = await import("../src/bot/memory-tidy.js");
const { configureMemoryModel } = await import("../src/bot/memory-model.js");
const { checkedMemoryText, commit } = await import("../src/bot/memory-store.js");
const { currentTurnSource } = await import("../src/bot/memory-source.js");
const { remember: rememberIn } = await import("../src/bot/memory-remember.js");
const { markSeen } = await import("../src/bot/memory-store.js");
const { runToollessCli } = await import("../src/toolless-cli.js");
const { api } = await import("../src/routes.js");

await ensureSchema();
await mode.setInstanceMode("single", stage);

// ── ① 内容闸 ──────────────────────────────────────────────────────────────
assert.equal(shared.memoryTextProblem("x".repeat(60)), null, "60 字整好可以");
assert.match(shared.memoryTextProblem("x".repeat(61))!, /最多 60 字/);
assert.match(shared.memoryTextProblem("用户喜欢简短。代码要带测试")!, /一句话/);
assert.match(shared.memoryTextProblem("第一行\n第二行")!, /一句话/);
assert.equal(shared.memoryTextProblem("用户喜欢简短的回答。"), null, "句末的句号不算两句");
for (const [text, multi] of [
  ["Likes tea. Avoid coffee.", true], ["喜欢茶。”也喜欢猫。", true], ["Use Node 22. Not 20", true], ["好!再见", true],
  ["Really?! ok", true], ["Likes tea.", false], ["Use v1.2 of the API", false], ["e.g. tea is fine", false],
  ["文件叫 a.b.c 就行", false], ["说“好的”就行", false],
  ["一句话！！", false], ["真的吗？！", false], ["好！！再见", true], ["Wait!! ok", true],
  ["喜欢茶。 也喜欢猫。", true], ["喜欢茶！  也喜欢猫", true], ["他说「好。」 然后走了", true], ["他说「好。 」", false], ["喜欢茶。」）", false],
] as const) assert.equal(shared.hasSentenceBreak(text), multi, `句界：${text}`);
for (const [text, kind] of [
  ["提交 0f9953c6f 修好了登录", "提交号"],
  ["任务 6PxP8yDBHPgG 还在跑", "任务 id"],
  ["分支 navi/6PxP8yDB 等合并", "任务分支"],
  ["记忆功能做到第 3 轮审查", "进度"],
  ["今天先别发版", "这一次的临时安排"],
] as const) assert.equal(rules.workStateKind(text), kind, text);
for (const text of ["用户喜欢简短的回答", "部署分支是 release", "派活给 codex 时用 gpt-5.6-sol 模型", "用户希望任务完成后再通知"]) {
  assert.equal(rules.workStateKind(text), null, `长期事实不该被当成工作状态：${text}`);
}
const book = [
  { text: "用户喜欢简短的回答" },
  { text: "用户在 navi 项目里用 npm workspaces" },
  { text: "交流时只说中文，代码和提交信息保持英文" },
  { text: "派活给 codex 时用 gpt-5.6-sol 模型" },
  { text: "用户不喜欢界面上出现多余的说明文字" },
  { text: "navi 的前端在 web 目录，用 vite" },
];
const near = (text: string) => rules.similarMemories(text, book).map((hit) => hit.memory.text);
assert.ok(near("用户偏好回答简短").includes("用户喜欢简短的回答"), "换个说法也认得出");
assert.ok(near("派给 codex 的活用 gpt-5.6-sol").includes("派活给 codex 时用 gpt-5.6-sol 模型"));
assert.ok(near("用户讨厌界面里堆说明文字").includes("用户不喜欢界面上出现多余的说明文字"));
assert.deepEqual(near("用户住在上海"), [], "只共用「用户」这种常见词不算相近");
assert.deepEqual(near("用户的猫叫咪咪"), []);
console.log("PASS ① 字数、单句、工作状态、意思相近");

// ── 准备：一个 Bot、一个普通项目、Bot 正在跑的一轮 ─────────────────────────
const at = new Date().toISOString();
const repo = join(stage, "repo");
mkdirSync(repo, { recursive: true });
await db.insert(projects).values({ id: "p-a", name: "alpha", repoPath: repo, apiKeys: null, workflowId: null, createdAt: at } as never);
await db.insert(tasks).values({ id: "t-a", projectId: "p-a", title: "普通任务", body: "", status: "running", activeTurnToken: "tok-a", createdAt: at, updatedAt: at } as never);

const app = new Hono();
app.use("*", authGate());
app.use("/api/*", resourceGate());
app.use("/api/*", botWriteGate());
app.use("/api/*", personalWriteGate());
app.route("/api", api);

type Reply = { status: number; body: Record<string, any>; list: Record<string, any>[]; text: string };
const call = async (path: string, method = "GET", headers: Record<string, string> = {}, body?: unknown): Promise<Reply> => {
  const res = await app.fetch(new Request(`http://127.0.0.1:4317${path}`, {
    method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  }));
  const text = await res.text();
  let parsed: unknown = {};
  try { parsed = JSON.parse(text); } catch { /* 看 text */ }
  return { status: res.status, body: Array.isArray(parsed) ? {} : parsed as Record<string, any>, list: Array.isArray(parsed) ? parsed as Record<string, any>[] : [], text };
};

/** 用户在页面上改 / 删：带上页面读到的那一版（在用的或归档里的）。 */
const versionOf = async (owner: string, memoryId: string) =>
  [...((await call(`/api/bots/${owner}/memory`)).body.items ?? []), ...(await call(`/api/bots/${owner}/memory/archive`)).list]
    .find((item: any) => item.id === memoryId)?.version ?? "";
const userPatch = async (owner: string, memoryId: string, text: string) =>
  call(`/api/bots/${owner}/memory/${memoryId}`, "PATCH", {}, { text, version: await versionOf(owner, memoryId) });
const userDelete = async (owner: string, memoryId: string) =>
  call(`/api/bots/${owner}/memory/${memoryId}?version=${encodeURIComponent(await versionOf(owner, memoryId))}`, "DELETE");

// 模型一律换成假的（近义核对、整理），不花真模型。各段按需改这两个函数。
let tidyModel: (prompt: string) => Promise<string> = async () => '{"ops":[]}';
let similarModel: (prompt: string) => Promise<string> = async () => '{"nos":[]}';
const similarPrompts: string[] = [];
configureMemoryModel(async (prompt, _bot, job) => {
  if (job === "similar") { similarPrompts.push(prompt); return similarModel(prompt); }
  return tidyModel(prompt);
});

const created = await call("/api/bots", "POST", {}, { name: "小记", persona: "说话简短。", executor: { agentType: "claude" } });
assert.equal(created.status, 201, created.text);
const botId = String(created.body.id);
const botTask = String(created.body.taskId);
const bot = (await botById(botId))!;
// Bot 每一轮一个回合凭证（openTurn 换）：请求带的是发请求那一轮的。
const asBot: Record<string, string> = { "x-navi-source-task-id": botTask, "x-navi-turn-token": "tok-bot" };
const asTaskA = { "x-navi-source-task-id": "t-a", "x-navi-turn-token": "tok-a" };
await db.update(tasks).set({ status: "running", activeTurnToken: "tok-bot" }).where(eq(tasks.id, botTask));

/** Bot 的对话开一轮：新的回合凭证、一条在跑的会话 + 转录里这一轮开头那句话（带记录身份）+ 这一轮里后来写下的 `later`；整本照常注入。 */
let turns_ = 0;
const openTurn = async (sessionId: string, turnStartedAt: string, said: string, seq: number, later: string[] = []) => {
  asBot["x-navi-turn-token"] = `tok-bot-${++turns_}`;
  await db.update(tasks).set({ status: "running", activeTurnToken: asBot["x-navi-turn-token"] }).where(eq(tasks.id, botTask));
  const dir = join(RUNS_DIR, botTask);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${sessionId}.md`), [
    `\x1e${JSON.stringify({ t: "user", agent: "claude", text: "更早的一句", at, seq: 1, turnStartedAt: "2026-01-01T00:00:00.000Z" })}`,
    "之前的回答",
    `\x1e${JSON.stringify({ t: "user", agent: "claude", text: said, at: turnStartedAt, seq, turnStartedAt })}`,
    ...later,
    "",
  ].join("\n"));
  await db.insert(sessions).values({
    id: sessionId, taskId: botTask, role: "single", agentType: "claude", executor: "claude", cwd: bot.homeDir,
    startedAt: turnStartedAt, turnStartedAt,
  } as never).onConflictDoUpdate({ target: sessions.id, set: { turnStartedAt, endedAt: null } });
  await botTurnFrame(bot, "claude", { fresh: false, sessionId, turnToken: asBot["x-navi-turn-token"]! });
};
const T1 = "2026-12-14T08:00:00.000Z";
await openTurn("s-1", T1, "以后回答都简短一点，我不爱看长篇", 7);

const events: Record<string, any>[] = [];
const unsubscribe = bus.subscribe((event) => { if (event.type === "bot.memory") events.push(event); });
const remember = (body: unknown) => call(`/api/tasks/${botTask}/bot-memory`, "POST", asBot, body);

// ── ② 「记住」工具 ─────────────────────────────────────────────────────────
assert.equal((await call(`/api/tasks/${botTask}/bot-memory`, "GET", asBot)).status, 200, "Bot 自己的对话有记忆（MCP 据此注册工具）");
assert.equal((await call("/api/tasks/t-a/bot-memory", "GET", asTaskA)).status, 404, "普通任务没有");
assert.equal((await call("/api/tasks/t-a/bot-memory", "POST", asTaskA, { action: "add", text: "x" })).status, 404);
assert.equal((await call(`/api/tasks/${botTask}/bot-memory`, "GET")).status, 404, "用户不走这条，用 /bots/:id/memory");

const first = await remember({ action: "add", text: "用户喜欢简短的回答" });
assert.equal(first.status, 200, first.text);
assert.match(String(first.body.message), /#1.*1\/40/);
const tooLong = await remember({ action: "add", text: "长".repeat(61) });
assert.equal(tooLong.status, 400, "超长直接拒收");
assert.match(String(tooLong.body.error), /最多 60 字/);
const workState = await remember({ action: "add", text: "提交 0f9953c6f 修好了登录" });
assert.equal(workState.status, 400);
assert.match(String(workState.body.error), /工作状态（提交号）/);
assert.equal(await checkedMemoryText("相关的框架叫 BotMemoryAbc"), "相关的框架叫 BotMemoryAbc", "不带数字、库里也没有这个任务的词放过");
await db.insert(tasks).values({ id: "LoginFixTask", projectId: "p-a", title: "x", body: "", status: "done", createdAt: at, updatedAt: at } as never);
const realTaskId = await remember({ action: "add", text: "登录的事看 LoginFixTask 那条" });
assert.equal(realTaskId.status, 400, "库里真有这个任务 id 就拦");
assert.match(String(realTaskId.body.error), /任务 id/);
const dup = await remember({ action: "add", text: "用户喜欢简短的回答" });
assert.equal(dup.status, 409);
assert.match(String(dup.body.error), /已经记着这一句了（#1）/);

const similar = await remember({ action: "add", text: "用户偏好回答简短" });
assert.equal(similar.status, 409, "意思相近的先退回");
assert.deepEqual(similar.body.similar, [{ no: 1, text: "用户喜欢简短的回答" }]);
assert.match(String(similar.body.error), /edit 改写其中一条.*unrelatedTo: \[1\]/);
const declared = await remember({ action: "add", text: "用户偏好回答简短", unrelatedTo: [1] });
assert.equal(declared.status, 200, "声明与 #1 无关之后允许新增");
const edited = await remember({ action: "edit", no: 2, text: "用户偏好先给结论再展开" });
assert.equal(edited.status, 200, edited.text);
assert.equal((await remember({ action: "add", text: "用户在 navi 项目里用 npm workspaces" })).status, 200);
const deleted = await remember({ action: "delete", no: 3, reason: "不是长期事实" });
assert.equal(deleted.status, 200, deleted.text);
assert.equal((await remember({ action: "edit", no: 3, text: "改不了" })).status, 404, "删掉的不能再改");
assert.equal((await remember({ action: "forget", no: 1 })).status, 400);

let memory = await call(`/api/bots/${botId}/memory`);
assert.equal(memory.status, 200);
assert.equal(memory.body.count, 2);
assert.equal(memory.body.limit, 40);
assert.deepEqual(memory.body.items.map((item: any) => item.text).sort(), ["用户喜欢简短的回答", "用户偏好先给结论再展开"].sort());
console.log("PASS ② 记住：新增 / 改写 / 删除、超长与工作状态拒收、相近先退回");

// ── ③ 溯源 ─────────────────────────────────────────────────────────────────
const one = memory.body.items.find((item: any) => item.no === 1);
assert.deepEqual(one.source, { sessionId: "s-1", turnStartedAt: T1, seq: 7, quote: "以后回答都简短一点，我不爱看长篇" }, "可点回是哪句话让它记下的");
const T2 = "2026-12-14T09:00:00.000Z";
await openTurn("s-1", T2, "其实我讨厌界面上堆说明文字", 12);
assert.equal((await remember({ action: "add", text: "用户不喜欢界面上出现多余的说明文字" })).status, 200);
let turns = await call(`/api/bots/${botId}/memory/turns?sessionId=s-1`);
const byTurn = Object.fromEntries(turns.list.map((turn) => [turn.turnStartedAt, turn]));
assert.deepEqual(byTurn[T1], { sessionId: "s-1", turnStartedAt: T1, seq: 7, added: 3, changed: 2 }, "第一轮记住 3 条、改了 2 条（改写、删除）");
assert.deepEqual(byTurn[T2], { sessionId: "s-1", turnStartedAt: T2, seq: 12, added: 1, changed: 0 });
assert.ok(events.some((event) => event.taskId === botTask && event.botId === botId && event.turn?.turnStartedAt === T2), "改动发 bot.memory 事件、带回合");
// 回合很长、中途还插了时间线旁注和一句追问：来源是这一轮开头那句话，不是尾部读到的第一条。
const T3 = "2026-12-14T09:30:00.000Z";
const record = (fields: Record<string, unknown>) => `\x1e${JSON.stringify({ agent: "claude", at: T3, turnStartedAt: T3, ...fields })}`;
await openTurn("s-1", T3, "请记住我住在杭州", 20, [
  ...Array.from({ length: 12 }, () => "长长的工具输出".repeat(8000)),
  record({ t: "system", text: "上下文已压缩", aside: true, seq: 22 }),
  record({ t: "user", text: "顺便说一句，别太啰嗦", seq: 23 }),
  "好的",
]);
assert.deepEqual(await currentTurnSource(botTask), { sessionId: "s-1", turnStartedAt: T3, seq: 20, quote: "请记住我住在杭州" }, "长回合：来源是开头那句");
await openTurn("s-1", T2, "其实我讨厌界面上堆说明文字", 12);
console.log("PASS ③ 每条可溯源到那句话（长回合也是开头那句），每个回合记住 / 改了几条");

// ── ④ 历史与撤销 ───────────────────────────────────────────────────────────
let history = await call(`/api/bots/${botId}/memory/history`);
assert.deepEqual(history.list.map((change) => change.op), ["add", "delete", "add", "edit", "add", "add"], "每次改动一条，最近的在前");
const deleteChange = history.list.find((change) => change.op === "delete")!;
assert.equal(deleteChange.actor, "bot");
assert.equal(deleteChange.reason, "不是长期事实");
assert.equal(deleteChange.source.quote, "以后回答都简短一点，我不爱看长篇");
assert.deepEqual(deleteChange.entries[0].after, { text: "用户在 navi 项目里用 npm workspaces", status: "archived", source: deleteChange.source }, "快照带着来源");
const archive = await call(`/api/bots/${botId}/memory/archive`);
assert.deepEqual(archive.list.map((item) => item.no), [3], "删掉的进归档");

// Bot 的凭证碰不到历史，也动不了用户那套接口。
for (const [path, method] of [
  [`/api/bots/${botId}/memory/changes/${deleteChange.id}/undo`, "POST"],
  [`/api/bots/${botId}/memory`, "POST"],
  [`/api/bots/${botId}/memory/${one.id}`, "DELETE"],
  [`/api/bots/${botId}/memory/tidy`, "POST"],
] as const) assert.equal((await call(path, method, asBot, { text: "x" })).status, 403, `Bot 不能 ${method} ${path}`);
assert.equal((await call(`/api/bots/${botId}/memory/history`, "GET", asBot)).status, 404, "Bot 读不到自己的历史接口（只有主人）");

const undone = await call(`/api/bots/${botId}/memory/changes/${deleteChange.id}/undo`, "POST");
assert.equal(undone.status, 200, undone.text);
assert.equal(undone.body.book.count, 4, "撤销删除 = 从归档回来");
assert.equal(undone.body.book.items.find((item: any) => item.no === 3).source?.turnStartedAt, T1, "撤销删除：来源跟着回来");
assert.equal((await call(`/api/bots/${botId}/memory/changes/${deleteChange.id}/undo`, "POST")).status, 409, "撤销过的不能再撤");
const redo = await call(`/api/bots/${botId}/memory/changes/${undone.body.change.id}/undo`, "POST");
assert.equal(redo.status, 200, "撤销本身也能撤回来");
assert.equal(redo.body.book.count, 3);

const editChange = history.list.find((change) => change.op === "edit")!;
assert.equal((await remember({ action: "edit", no: 2, text: "用户偏好先说结论" })).status, 200);
const stale = await call(`/api/bots/${botId}/memory/changes/${editChange.id}/undo`, "POST");
assert.equal(stale.status, 409, "之后又改过就不能直接撤");
assert.match(String(stale.body.error), /#2 在这次之后又改过/);

const addChange = (await call(`/api/bots/${botId}/memory/history`)).list.find((change) => change.op === "add" && change.entries[0].no === 4)!;
const undoAdd = await call(`/api/bots/${botId}/memory/changes/${addChange.id}/undo`, "POST");
assert.equal(undoAdd.status, 200);
assert.ok(!(await call(`/api/bots/${botId}/memory/archive`)).list.some((item) => item.no === 4), "撤销新增不进归档");
const addedIn = async (turnStartedAt: string) =>
  (await call(`/api/bots/${botId}/memory/turns?sessionId=s-1`)).list.find((turn) => turn.turnStartedAt === turnStartedAt)?.added ?? 0;
assert.equal(await addedIn(T2), 0, "撤销了的不算进那一轮的「记住了 N 条」");
events.length = 0;
const redoAdd = await call(`/api/bots/${botId}/memory/changes/${undoAdd.body.change.id}/undo`, "POST");
assert.equal(redoAdd.status, 200, redoAdd.text);
assert.equal(await addedIn(T2), 1, "撤销的撤销：那一轮又算回来");
assert.ok(events.some((event) => event.turn?.turnStartedAt === T2), "撤销也通知原来那一轮");
assert.deepEqual(redoAdd.body.book.items.find((item: any) => item.no === 4).source,
  { sessionId: "s-1", turnStartedAt: T2, seq: 12, quote: "其实我讨厌界面上堆说明文字" }, "恢复回来的新增带着原来的来源");
const effective = Object.fromEntries((await call(`/api/bots/${botId}/memory/history`)).list.map((change) => [change.id, change.effective]));
assert.deepEqual([effective[addChange.id], effective[undoAdd.body.change.id], effective[redoAdd.body.change.id]], [true, false, true], "按整条撤销链算算不算数");
// 每次改动只能撤一次：A 撤了（U）又撤回来（V），要再撤掉得撤 V，不能对 A 再开一条撤销（否则撤销关系分叉，
// 旧的那条分支还能接着改正文，本子、历史、那一轮的计数就各说各的）。
const undoAgain = await call(`/api/bots/${botId}/memory/changes/${addChange.id}/undo`, "POST");
assert.equal(undoAgain.status, 409, "撤过的不能再开一条撤销");
assert.match(String(undoAgain.body.error), /撤销最后那一次撤销/);
assert.equal((await call(`/api/bots/${botId}/memory/changes/${undoAdd.body.change.id}/undo`, "POST")).status, 409, "U 已经被 V 撤了");
const undoRedo = await call(`/api/bots/${botId}/memory/changes/${redoAdd.body.change.id}/undo`, "POST");
assert.equal(undoRedo.status, 200, undoRedo.text);
assert.ok(!undoRedo.body.book.items.some((item: any) => item.no === 4), "撤掉 V：#4 不在本子里");
assert.equal(await addedIn(T2), 0, "那一轮的计数跟本子一致");
const chain = Object.fromEntries((await call(`/api/bots/${botId}/memory/history`)).list.map((change) => [change.id, change.effective]));
assert.deepEqual([chain[addChange.id], chain[undoAdd.body.change.id], chain[redoAdd.body.change.id], chain[undoRedo.body.change.id]],
  [false, true, false, true], "历史里的「算不算数」跟本子一致");
// 改走又改回同一句：正文跟那次改完一样，但中间有过别的改动，不能越过它们去撤。
const zAdd = await call(`/api/bots/${botId}/memory`, "POST", {}, { text: "用户的猫叫团子" });
const zId = zAdd.body.change.entries[0].memoryId;
const zAway = await userPatch(botId, zId, "用户的猫叫豆包");
const zBack = await userPatch(botId, zId, "用户的猫叫团子");
assert.equal(zBack.status, 200, zBack.text);
assert.equal((await call(`/api/bots/${botId}/memory/changes/${zAdd.body.change.id}/undo`, "POST")).status, 409, "正文一样也不能越过后面的改动撤");
const zUndoBack = await call(`/api/bots/${botId}/memory/changes/${zBack.body.change.id}/undo`, "POST");
assert.equal(zUndoBack.status, 200, "从最后那次往回撤可以");
assert.equal((await userPatch(botId, zId, "用户的猫叫年糕")).status, 200);
assert.equal((await call(`/api/bots/${botId}/memory/changes/${zUndoBack.body.change.id}/undo`, "POST")).status, 409, "撤回来之前又改过：不能再做回");
assert.equal((await call(`/api/bots/${botId}/memory/changes/${zAway.body.change.id}/undo`, "POST")).status, 409);
assert.equal((await userDelete(botId, zId)).status, 200);
assert.equal((await call(`/api/bots/${botId}/memory/history?limit=1.5`)).status, 200, "条数是小数也不 500");
const ofOne = await call(`/api/bots/${botId}/memory/history?memoryId=${one.id}&limit=5`);
assert.deepEqual(ofOne.list.map((change) => change.op), ["add"], "单条历史在查询层按记忆筛");
await assert.rejects(
  commit(bot, { op: "merge", actor: "tidy", source: null }, () => [{ memoryId: one.id, text: "甲", status: "active" }, { memoryId: one.id, text: "乙", status: "archived" }]),
  /只能出现一次/, "同一条在一次改动里写两次：共同写入口拒");
console.log("PASS ④ 历史、撤销、撤销的撤销（直链，本子 / 历史 / 计数一致）；Bot 改不到历史");

// ── ② 续：近义 ──────────────────────────────────────────────────────────────
// 词面一个字不重合，近义那一路（问 Bot 的执行器）认出来；同一句话、同一本只问一次；那一路跑不成时词面照拦。
similarModel = async (prompt) => prompt.includes("新的一句：答复越短越好") ? '好的\n```json\n{"nos":["#1", 1]}\n```' : '{"nos":[]}';
assert.deepEqual(rules.similarMemories("答复越短越好", [{ text: "用户喜欢简短的回答" }]), [], "这一对词面认不出来");
const asked = similarPrompts.length;
const semantic = await remember({ action: "add", text: "答复越短越好" });
assert.equal(semantic.status, 409, semantic.text);
assert.deepEqual(semantic.body.similar, [{ no: 1, text: "用户喜欢简短的回答" }], "近义认出 #1（写成字符串的编号也认）");
assert.match(similarPrompts.at(-1)!, /新的一句：答复越短越好[\s\S]*#1 用户喜欢简短的回答\n#2 用户偏好先说结论\n\n/, "问的是整本在用的");
const declaredSemantic = await remember({ action: "add", text: "答复越短越好", unrelatedTo: [1] });
assert.equal(declaredSemantic.status, 200, declaredSemantic.text);
assert.equal(similarPrompts.length, asked + 1, "同一句话、同一本只问一次");
assert.equal((await userDelete(botId, declaredSemantic.body.change.entries[0].memoryId)).status, 200);
// 近义那一路跑不成 = 没查过：不放行（词面认不出的那种重复就是这么漏进来的）。
const bookNow = async () => (await call(`/api/bots/${botId}/memory`)).body.items.map((item: any) => item.text).sort();
const unchecked = await bookNow();
// 编号列表里有一项认不出（不是编号、本子里没有这一号），整份都不可信：丢掉那几项剩个空列表，就成了「没有相近的」。
const brokenReplies = ['{"nos":[1, 99]}', '{"nos":["一"]}', '{"nos":[null]}', '{"nos":[{"no":1}]}', '{"nos":[1.5]}', "我觉得没有"];
for (const broken of [async () => { throw new Error("执行器挂了"); }, ...brokenReplies.map((said) => async () => said)]) {
  similarModel = broken;
  const refused = await remember({ action: "add", text: "回复请用中文" });
  assert.equal(refused.status, 503, refused.text);
  assert.match(String(refused.body.error), /没能核对/);
}
assert.deepEqual(await bookNow(), unchecked, "没核对成的一句没进本子");
// 核对要对落库那一刻的本子成立：模型在想的时候用户加了一句同义的，按新的一版重查。
let concurrentNo = 0;
similarModel = async (prompt) => {
  if (!prompt.includes("新的一句：交流时只说中文")) return '{"nos":[]}';
  if (!concurrentNo) {
    const userSaid = await call(`/api/bots/${botId}/memory`, "POST", {}, { text: "所有答复请用汉语" });
    assert.equal(userSaid.status, 201, userSaid.text);
    concurrentNo = userSaid.body.change.entries[0].no;
    return '{"nos":[]}';
  }
  return JSON.stringify({ nos: [concurrentNo] });
};
const raced = await remember({ action: "add", text: "交流时只说中文" });
assert.equal(raced.status, 409, `核对期间加进来的那句也要查到：${raced.text}`);
assert.deepEqual(raced.body.similar, [{ no: concurrentNo, text: "所有答复请用汉语" }]);
// 声明无关只对看过的那句话算数：编号没变、话被改了，要重新表态。
const concurrentId = (await call(`/api/bots/${botId}/memory`)).body.items.find((item: any) => item.no === concurrentNo).id;
assert.equal((await userPatch(botId, concurrentId, "所有答复请用简体中文")).status, 200);
const restated = await remember({ action: "add", text: "交流时只说中文", unrelatedTo: [concurrentNo] });
assert.equal(restated.status, 409, "看过的是旧话，声明不算数");
assert.deepEqual(restated.body.similar, [{ no: concurrentNo, text: "所有答复请用简体中文" }]);
const declaredNew = await remember({ action: "add", text: "交流时只说中文", unrelatedTo: [concurrentNo] });
assert.equal(declaredNew.status, 200, declaredNew.text);
for (const memoryId of [concurrentId, declaredNew.body.change.entries[0].memoryId]) {
  assert.equal((await userDelete(botId, memoryId)).status, 200);
}
similarModel = async () => '{"nos":[]}';
console.log("PASS ② 近义：词面认不出的由模型认出，结论按句子和本子缓存；跑不成不放行；核对期间本子变了重查");

// ── ⑤ 用户手动 ─────────────────────────────────────────────────────────────
const userAdd = await call(`/api/bots/${botId}/memory`, "POST", {}, { text: "今天起发版走 release 分支" });
assert.equal(userAdd.status, 201, "用户写的不过工作状态那道闸");
assert.equal(userAdd.body.change.actor, "user");
assert.equal(userAdd.body.change.source, null);
const userMemory = userAdd.body.change.entries[0].memoryId;
assert.equal((await call(`/api/bots/${botId}/memory`, "POST", {}, { text: "长".repeat(61) })).status, 400, "字数照样限");
assert.equal((await call(`/api/bots/${botId}/memory`, "POST", {}, { text: "喜欢茶。 也喜欢猫。" })).status, 400, "单句照样限（句号后隔着空格也是两句）");
assert.equal((await userPatch(botId, userMemory, "发版走 release 分支")).status, 200);
assert.equal((await userDelete(botId, userMemory)).status, 200);
assert.equal((await userDelete(botId, userMemory)).status, 404, "删过的再删 404");
assert.equal((await call(`/api/bots/${botId}/memory/nope`, "PATCH", {}, { text: "x", version: "v" })).status, 404);
const userEdit = await userPatch(botId, one.id, "用户喜欢很短的回答");
assert.equal(userEdit.status, 200, userEdit.text);
assert.equal(userEdit.body.book.items.find((item: any) => item.no === 1).source, null, "用户改写后，来源是用户自己");
const editBack = await call(`/api/bots/${botId}/memory/changes/${userEdit.body.change.id}/undo`, "POST");
assert.deepEqual(editBack.body.book.items.find((item: any) => item.no === 1).source, one.source, "撤销改写：来源跟着回来");
// 手动改、删带的是页面读到的那一版：没带拒，之后被改过拒并带回最新的。
const stamp = await call(`/api/bots/${botId}/memory`, "POST", {}, { text: "用户的咖啡不加糖" });
const stampId = stamp.body.change.entries[0].memoryId;
const stampSeen = await versionOf(botId, stampId);
assert.equal((await call(`/api/bots/${botId}/memory/${stampId}`, "PATCH", {}, { text: "用户的咖啡加奶" })).status, 400, "没带版本拒");
assert.equal((await userPatch(botId, stampId, "用户的咖啡加奶")).status, 200, "另一个页面先改了");
const stalePatch = await call(`/api/bots/${botId}/memory/${stampId}`, "PATCH", {}, { text: "用户的咖啡加糖", version: stampSeen });
assert.equal(stalePatch.status, 409, "拿旧版本改：拒");
assert.equal(stalePatch.body.current.text, "用户的咖啡加奶", "带回最新的");
assert.equal((await call(`/api/bots/${botId}/memory/${stampId}?version=${stampSeen}`, "DELETE")).status, 409, "拿旧版本删：拒");
assert.equal((await userDelete(botId, stampId)).status, 200);

// Bot 按它看到的那一版改、删：开回合时看到「住在杭州」，回答期间用户改成北京，它再按旧的删 / 改就退回最新的。
const moved = await call(`/api/bots/${botId}/memory`, "POST", {}, { text: "用户住在杭州" });
const cityRow = moved.body.change.entries[0];
await openTurn("s-1", "2026-12-14T09:40:00.000Z", "我搬家了", 30);
assert.equal((await userPatch(botId, cityRow.memoryId, "用户已搬到北京")).status, 200);
for (const stale of [{ action: "delete", no: cityRow.no }, { action: "edit", no: cityRow.no, text: "用户住在上海" }, { action: "delete", no: cityRow.no, was: "用户住在杭州" }]) {
  const refused = await remember(stale);
  assert.equal(refused.status, 409, `${JSON.stringify(stale)}：${refused.text}`);
  assert.equal(refused.body.current.text, "用户已搬到北京", "退回现在的样子");
  assert.match(String(refused.body.error), /was: "用户已搬到北京"/);
}
assert.equal((await call(`/api/bots/${botId}/memory`)).body.items.find((item: any) => item.id === cityRow.memoryId).text, "用户已搬到北京", "北京那句没被动");
const ownEdit = await remember({ action: "add", text: "用户爱吃辣" });
assert.equal((await remember({ action: "edit", no: ownEdit.body.change.entries[0].no, text: "用户很能吃辣" })).status, 200, "这一轮自己改过的不算别人动过");
const acked = await remember({ action: "delete", no: cityRow.no, was: "用户已搬到北京" });
assert.equal(acked.status, 200, `看过最新的再删：${acked.text}`);
assert.equal((await userDelete(botId, ownEdit.body.change.entries[0].memoryId)).status, 200);

// 跨回合：上一轮已经进来、还没落库的改 / 删 / 增，回合停了又开了新一轮之后再落库 —— 一律不做，新一轮看到的那一版
// 也不能借给它用（带上 was 也不行：那是旧一轮的判断）。
const moved2 = await call(`/api/bots/${botId}/memory`, "POST", {}, { text: "用户住在深圳" });
const shenzhen = moved2.body.change.entries[0];
await openTurn("s-1", "2026-12-14T09:50:00.000Z", "我又搬家了", 40);
const oldToken = asBot["x-navi-turn-token"]!;
assert.equal((await userPatch(botId, shenzhen.memoryId, "用户住在广州")).status, 200);
await openTurn("s-1", "2026-12-14T09:55:00.000Z", "新的一轮", 44);
for (const late of [{ action: "delete", no: shenzhen.no }, { action: "edit", no: shenzhen.no, text: "用户住在上海" }, { action: "delete", no: shenzhen.no, was: "用户住在广州" }]) {
  const refused = await rememberIn(bot, late, oldToken).then(() => null, (error: Error) => error);
  assert.match(String(refused?.message), /那一轮已经结束/, `旧一轮的 ${JSON.stringify(late)} 不能落库`);
}
assert.equal((await call(`/api/bots/${botId}/memory`)).body.items.find((item: any) => item.id === shenzhen.memoryId).text, "用户住在广州", "新内容没被旧请求动");
// 已读记录也认回合：这一轮注入之后用户又改了，那一行被别的回合覆盖，这一轮不能拿别人的「看过」当自己的。
assert.equal((await userPatch(botId, shenzhen.memoryId, "用户住在成都")).status, 200);
await markSeen(botId, "tok-someone-else", Number.MAX_SAFE_INTEGER);
const borrowed = await remember({ action: "delete", no: shenzhen.no });
assert.equal(borrowed.status, 409, `别的回合的已读记录不算数：${borrowed.text}`);
assert.equal(borrowed.body.current.text, "用户住在成都");
// 还在等模型的新增，回合换了以后也不落库。
let releaseAdd!: () => void;
const addGate = new Promise<void>((resolve) => { releaseAdd = resolve; });
const askedBefore = similarPrompts.length;
similarModel = async () => { await addGate; return '{"nos":[]}'; };
const lateAdd = remember({ action: "add", text: "用户周末去游泳" });
while (similarPrompts.length === askedBefore) await new Promise((resolve) => setTimeout(resolve, 5));
await openTurn("s-1", "2026-12-14T09:58:00.000Z", "再开一轮", 48);
releaseAdd();
const lateAdded = await lateAdd;
assert.equal(lateAdded.status, 409, lateAdded.text);
assert.match(String(lateAdded.body.error), /那一轮已经结束/);
similarModel = async () => '{"nos":[]}';
assert.ok(!(await call(`/api/bots/${botId}/memory`)).body.items.some((item: any) => item.text === "用户周末去游泳"));
assert.equal((await userDelete(botId, shenzhen.memoryId)).status, 200);
await openTurn("s-1", T2, "其实我讨厌界面上堆说明文字", 12);
console.log("PASS ⑤ 用户手动增、改、删（带版本）；Bot 改、删按它这一轮看到的那一版，回合换了旧请求不落库");

// ── ⑦ 注入（放在填满之前，看得清） ───────────────────────────────────────
// 记忆是常驻层的一段（bot/context-view.ts）：新起的上下文整份带；续上的会话里没变就不重发，一变就补新版。
const injectToken = asBot["x-navi-turn-token"]!;
const fresh = await botTurnFrame(bot, "claude", { fresh: true, sessionId: "s-inject", turnToken: injectToken });
assert.match(fresh.brief, /【能做什么】[\s\S]*remember 工具[\s\S]*不记工作状态/, "新上下文讲规矩");
assert.match(fresh.brief, /【记忆】\n2\/40 条[^\n]*\n#1 用户喜欢简短的回答\n#2 用户偏好先说结论\n/, "整本带着，按编号排");
assert.ok(fresh.brief.indexOf("【人设】") >= 0 && fresh.brief.indexOf("【人设】") < fresh.brief.indexOf("【记忆】"), "人设在记忆前面");
await fresh.accepted("s-inject");
assert.equal((await botTurnFrame(bot, "claude", { fresh: false, sessionId: "s-inject", turnToken: injectToken })).brief, "", "续上的会话、记忆没变：不重发");
const tweak = await userPatch(botId, one.id, "用户喜欢很短的回答");
const refreshed = await botTurnFrame(bot, "claude", { fresh: false, sessionId: "s-inject", turnToken: injectToken });
assert.match(refreshed.brief, /^【你的设定或记忆有更新[\s\S]*#1 用户喜欢很短的回答/, "记忆变了：续上的会话补新版");
assert.equal((await call(`/api/bots/${botId}/memory/changes/${tweak.body.change.id}/undo`, "POST")).status, 200);
console.log("PASS ⑦ 整本在常驻层：新上下文整份带，续上的会话变了才补新版");

// ── ② 续：满了拒 ───────────────────────────────────────────────────────────
// 自动整理先换成「什么都不做」，免得填的过程中它把本子收掉。
const prompts: string[] = [];
tidyModel = async (prompt) => { prompts.push(prompt); return '{"ops":[]}'; };
const filler = (index: number) => `第${"甲乙丙丁戊己庚辛壬癸"[index % 10]}${"子丑寅卯辰巳午未申酉戌亥"[Math.floor(index / 10)]}号规矩`;
for (let index = 0; (await call(`/api/bots/${botId}/memory`)).body.count < 40; index += 1) {
  const added = await call(`/api/bots/${botId}/memory`, "POST", {}, { text: `${filler(index)}：${"天地玄黄宇宙洪荒日月盈昃辰宿列张"[index % 16]}${index}` });
  assert.equal(added.status, 201, added.text);
}
const full = await remember({ action: "add", text: "用户养了一只猫" });
assert.equal(full.status, 409, "满 40 条拒");
assert.match(String(full.body.error), /记忆已满（40 条）：先合并或删除/);
assert.equal((await call(`/api/bots/${botId}/memory`, "POST", {}, { text: "用户养了一只猫" })).status, 409, "用户手动加也一样");
const restoreBlocked = (await call(`/api/bots/${botId}/memory/history`, "GET", {}, undefined)).list
  .find((change) => change.op === "delete" && change.actor === "user")!;
assert.equal((await call(`/api/bots/${botId}/memory/changes/${restoreBlocked.id}/undo`, "POST")).status, 409, "满了从归档撤回来也不行");
assert.ok(prompts.length >= 1, "到快满的线自动整理过");
console.log("PASS ② 满了拒，提示先合并或删除；快满时自动整理");

// ── ⑥ 整理 ─────────────────────────────────────────────────────────────────
const before = (await call(`/api/bots/${botId}/memory`)).body.items as { no: number; text: string }[];
const nos = before.map((item) => item.no).sort((a, b) => a - b);
tidyModel = async () => "好的：\n```json\n" + JSON.stringify({ ops: [
    { op: "merge", nos: [1, 2], text: "用户要简短、先给结论的回答" },
    { op: "delete", no: nos[5], reason: "重复" },
    { op: "delete", no: nos[5], reason: "又删一次" },
    { op: "merge", nos: [nos[6], nos[6]], text: "同一条" },
    { op: "merge", nos: [nos[20], nos[21], nos[20]], text: "部分重复" },
    { op: "merge", nos: [nos[22]], text: "只有一条" },
    { op: "delete", no: 999 },
    { op: "merge", nos: [nos[7], nos[8]], text: "x".repeat(61) },
    { op: "merge", nos: [nos[9], nos[10]], text: "提交 0f9953c6f 之后的规矩" },
    { op: "edit", no: nos[11], text: "改写一条" },
    { op: "delete", no: nos[12] }, { op: "delete", no: nos[13] }, { op: "delete", no: nos[14] },
    { op: "delete", no: nos[15] }, { op: "delete", no: nos[16] }, { op: "delete", no: nos[17] },
    { op: "delete", no: nos[18] }, { op: "delete", no: nos[19] },
  ] }) + "\n```";
// 填的时候自动触发的那次整理在后台：等它收完，免得手动这一次接上的是它。
await new Promise((resolve) => setTimeout(resolve, 100));
const tidied = await call(`/api/bots/${botId}/memory/tidy`, "POST");
assert.equal(tidied.status, 200, tidied.text);
const budget = tidy.tidyBudget(40);
assert.equal(budget, 10, "一次最多动四分之一");
const touched = tidied.body.applied.reduce((sum: number, change: any) => sum + change.entries.length, 0);
assert.ok(touched <= budget, `动了 ${touched} 条，超过上限`);
assert.equal(touched, budget, "上限以内的合格操作都做了");
const why = tidied.body.rejected.map((item: any) => item.why).join(" | ");
assert.equal(tidied.body.rejected.filter((item: any) => item.why === "一个操作里编号不能重复").length, 2, "整条重复、部分重复都拒");
for (const expected of ["同一条不能出现在两个操作里", "合并至少要两条不同的", "编号不在记忆里", "最多 60 字", "工作状态（提交号）", "只能是 merge", "超出一次能动的上限"]) {
  assert.ok(why.includes(expected), `该拒「${expected}」：${why}`);
}
const merged = tidied.body.applied[0];
assert.equal(merged.op, "merge");
assert.equal(merged.actor, "tidy");
assert.deepEqual(merged.entries.map((entry: any) => ({ text: entry.after.text, status: entry.after.status })),
  [{ text: "用户要简短、先给结论的回答", status: "active" }, { text: "用户偏好先说结论", status: "archived" }]);
assert.ok((await call(`/api/bots/${botId}/memory`)).body.items.some((item: any) => item.text === "用户要简短、先给结论的回答"), "合并结果留在本子里");
assert.equal(tidied.body.book.count, 40 - budget + 1, "合并留一条，其余进归档");
const archivedNow = (await call(`/api/bots/${botId}/memory/archive`)).list.map((item) => item.no);
assert.ok(archivedNow.includes(2) && archivedNow.includes(nos[5]!), "合并掉的、删掉的都在归档");
// 整理的每个操作都能单独撤销。
assert.equal((await call(`/api/bots/${botId}/memory/changes/${merged.id}/undo`, "POST")).status, 200);
const afterUndo = (await call(`/api/bots/${botId}/memory`)).body.items as { no: number; text: string }[];
assert.equal(afterUndo.find((item) => item.no === 1)?.text, "用户喜欢简短的回答", "撤销合并：原样回来");
assert.ok(afterUndo.some((item) => item.no === 2));
// 模型胡说时整笔不做。
tidyModel = async () => "我觉得都挺好的";
const nonsense = await call(`/api/bots/${botId}/memory/tidy`, "POST");
assert.match(String(nonsense.body.error), /JSON/);
assert.equal(nonsense.body.applied.length, 0);
assert.match(String((await call(`/api/bots/${botId}/memory`)).body.lastTidy?.error), /JSON/, "整理没跑成的原因留在整本里（自动跑的没人等结果）");
// 给模型看的提示：只给合并 / 删除两种，带上限。
assert.match(tidy.tidyPrompt(bot, [], 3), /只能提两种操作[\s\S]*最多动 3 条[\s\S]*不能新增/);
console.log("PASS ⑥ 整理：只合并 / 删除、逐条核对、最多四分之一、删的进归档、可单独撤销");

// ── ⑩ 升级：head 出现之前的老数据 ───────────────────────────────────────────
const old = await call("/api/bots", "POST", {}, { name: "老本子", executor: { agentType: "claude" } });
assert.equal(old.status, 201, old.text);
const oldBot = String(old.body.id);
const oldMemory = (path: string, method = "GET", body?: unknown) => call(`/api/bots/${oldBot}/memory${path}`, method, {}, body);
const undoOld = (changeId: string) => oldMemory(`/changes/${changeId}/undo`, "POST");
// 一：新增后改写。二：A 新增、B 改写、U 撤销 B、C 再改写。三：A 新增、U 撤销、V 撤销 U，再对 A 开第二条撤销 W ——
// 老规矩只比正文，放过了这种分叉；新规矩不收，只能直接写库造出来。
const dog = await oldMemory("", "POST", { text: "用户的狗叫旺财" });
const dogId = dog.body.change.entries[0].memoryId;
const dogEdit = await userPatch(oldBot, dogId, "用户的狗叫来福");
const tea = await oldMemory("", "POST", { text: "用户只喝茶" });
const teaId = tea.body.change.entries[0].memoryId;
const teaB = await userPatch(oldBot, teaId, "用户也喝咖啡");
const teaU = await undoOld(teaB.body.change.id);
const teaC = await userPatch(oldBot, teaId, "用户只喝牛奶");
const city = await oldMemory("", "POST", { text: "用户住在杭州" });
const cityId = city.body.change.entries[0].memoryId;
const cityU = await undoOld(city.body.change.id);
const cityV = await undoOld(cityU.body.change.id);
for (const reply of [dogEdit, teaB, teaU, teaC, cityU, cityV]) assert.equal(reply.status, 200, reply.text);
const cityAfter = cityV.body.change.entries[0].after;
await db.insert(botMemoryChanges).values({
  id: "legacy-fork-w", botId: oldBot, op: "undo", actor: "user", at, sourceSessionId: null, sourceTurnStartedAt: null, sourceSeq: null, sourceQuote: null,
  reason: null, entries: [{ memoryId: cityId, no: 3, before: cityAfter, after: null }], undoOf: city.body.change.id, undoneBy: null,
});
await db.update(botMemoryChanges).set({ undoneBy: "legacy-fork-w" }).where(eq(botMemoryChanges.id, city.body.change.id));
await db.update(botMemories).set({ status: "retracted" }).where(eq(botMemories.id, cityId));

const headsNow = async () => Object.fromEntries((await db.select().from(botMemories)).map((row) => [row.id, row.head]));
const prevsNow = async () => Object.fromEntries((await db.select().from(botMemoryChanges)).map((row) => [row.id, row.entries.map((entry) => entry.prev)]));
const heads = await headsNow();
const prevs = await prevsNow();
// 退回老格式：没有 head 列，entries 里没有 prev。然后照启动时那样升级。
await dbClient.execute("ALTER TABLE bot_memories DROP COLUMN head");
for (const row of await db.select().from(botMemoryChanges)) {
  await db.update(botMemoryChanges).set({ entries: row.entries.map(({ prev: _prev, ...entry }) => entry) }).where(eq(botMemoryChanges.id, row.id));
}
await addMemoryHeads(dbClient);
const rebuilt = await headsNow();
assert.ok(rebuilt[cityId]?.startsWith(LEGACY_BROKEN), "分叉那条重建不了，记成断了");
delete heads[cityId];
delete rebuilt[cityId];
assert.deepEqual(rebuilt, heads, "其余每条的 head 重建得跟原来一模一样（两个 Bot 的全部历史）");
const rebuiltPrevs = await prevsNow();
for (const changeId of [cityU.body.change.id, cityV.body.change.id, "legacy-fork-w"]) { delete prevs[changeId]; delete rebuiltPrevs[changeId]; }
assert.deepEqual(rebuiltPrevs, prevs, "历史里每条的 prev 也一样");
await addMemoryHeads(dbClient);
assert.equal((await headsNow())[dogId], rebuilt[dogId], "列已经在了就不再动");

const dogUndo = await undoOld(dogEdit.body.change.id);
assert.equal(dogUndo.status, 200, `升级前的最后一次改写照样能撤：${dogUndo.text}`);
assert.equal(dogUndo.body.book.items.find((item: any) => item.id === dogId).text, "用户的狗叫旺财");
const teaRestore = await undoOld(teaU.body.change.id);
assert.equal(teaRestore.status, 409, "撤销 U 要越过后来的 C：拒");
assert.equal((await oldMemory("")).body.items.find((item: any) => item.id === teaId).text, "用户只喝牛奶", "C 写好的没被覆盖");
assert.equal((await undoOld(teaC.body.change.id)).status, 200, "先撤 C");
const teaRedo = await undoOld(teaU.body.change.id);
assert.equal(teaRedo.status, 200, teaRedo.text);
assert.equal(teaRedo.body.book.items.find((item: any) => item.id === teaId).text, "用户也喝咖啡", "再撤 U = 做回 B");
for (const changeId of [cityV.body.change.id, "legacy-fork-w", cityU.body.change.id]) {
  const refused = await undoOld(changeId);
  assert.equal(refused.status, 409, refused.text);
}
assert.match(String((await undoOld(cityV.body.change.id)).body.error), /对不上了，这一次不能撤销/, "断了的那条明说为什么");
assert.equal((await db.select().from(botMemories).where(eq(botMemories.id, cityId)))[0]!.status, "retracted", "断了的那条原样不动");
assert.equal((await call(`/api/bots/${oldBot}`, "DELETE")).status, 200);
console.log("PASS ⑩ 升级：老数据按历史重建版本关系，重建不了的撤销明确拒");

// ── ⑧ 删 Bot ───────────────────────────────────────────────────────────────
// 一句「记住」已经进来、正在等近义模型，这时回合停了、Bot 被删：它落库时要被拒，不能在删完以后插回来。
let release!: () => void;
const gate = new Promise<void>((resolve) => { release = resolve; });
const waiting = similarPrompts.length;
similarModel = async () => { await gate; return '{"nos":[]}'; };
const inFlight = remember({ action: "add", text: "用户周末喜欢爬山" });
while (similarPrompts.length === waiting) await new Promise((resolve) => setTimeout(resolve, 5));
await db.update(tasks).set({ status: "done", activeTurnToken: null }).where(eq(tasks.id, botTask));
await db.update(sessions).set({ endedAt: at }).where(eq(sessions.taskId, botTask));
const gone = await call(`/api/bots/${botId}`, "DELETE");
assert.equal(gone.status, 200, gone.text);
release();
const late = await inFlight;
assert.equal(late.status, 404, late.text);
assert.match(String(late.body.error), /已经删了/);
assert.equal((await db.select().from(botMemories).where(eq(botMemories.botId, botId))).length, 0);
assert.equal((await db.select().from(botMemoryChanges).where(eq(botMemoryChanges.botId, botId))).length, 0);
assert.equal((await call(`/api/bots/${botId}/memory`)).status, 404);
console.log("PASS ⑧ 删 Bot 连记忆和历史一起删");

// ── ⑨ 不带工具的一次性调用 ─────────────────────────────────────────────────
type RunOpts = { cwd: string; extraArgs?: string[]; confine?: { writeRoot: string; protectedPaths: string[]; hiddenPaths: string[] }; withoutNaviMcp?: boolean };
const launched: RunOpts[] = [];
const fakeExecutor = (type: string, events: Record<string, unknown>[] = [{ kind: "text", text: "好" }, { kind: "done", exitStatus: 0 }]) => ({
  type, label: `假${type}`,
  run: (opts: RunOpts) => {
    launched.push(opts);
    return { events: (async function* () { yield* events; })(), kill() {} };
  },
}) as never;
const RUN = { kind: "test", label: "测试调用", owner: null, timeoutMs: 10_000, maxChars: 1_000 };
for (const type of ["gemini", "opencode"]) {
  await assert.rejects(runToollessCli(fakeExecutor(type), "p", RUN), /只能用 claude、codex 或 antigravity/, `${type} 关不掉工具：拒跑`);
}
assert.equal(launched.length, 0, "拒跑 = 根本没起");
for (const type of ["claude", "codex", "antigravity"]) {
  assert.equal(await runToollessCli(fakeExecutor(type), "p", RUN), "好");
  const opts = launched.at(-1)!;
  assert.equal(opts.withoutNaviMcp, true, `${type}：不注入 navi MCP`);
  assert.equal(opts.confine?.writeRoot, opts.cwd, `${type}：只能写自己的临时目录`);
  assert.deepEqual(opts.confine?.protectedPaths, [], `${type}：没有任何开口`);
  for (const hidden of [homedir(), repo]) assert.ok(opts.confine?.hiddenPaths.includes(hidden), `${type}：读不到 ${hidden}`);
  assert.equal(opts.extraArgs?.includes("--tools") ?? false, type === "claude", `${type}：claude 另外关掉全部工具`);
  assert.equal(opts.cwd.startsWith(BOTS_DIR), type === "antigravity", `${type}：agy 的沙箱默认放开系统临时目录，不能在那儿起`);
  assert.equal(existsSync(dirname(opts.cwd)), false, `${type}：跑完连旁边的数据一起删`);
}
await assert.rejects(runToollessCli(fakeExecutor("codex", [{ kind: "tool", name: "Bash" }]), "p", RUN), /调用了工具/, "碰到工具事件照样作废");
console.log("PASS ⑨ 一次性调用在起跑层关进沙箱，别的执行器拒跑");

unsubscribe();
console.log("test-bot-memory: all passed");
process.exit(0);
