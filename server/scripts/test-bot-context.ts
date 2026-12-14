// Bot 对话的上下文管理（docs/bots.md §2）。
//
// 钉的是这几件事（摘要模型用替身，不起真 CLI）：
//   ① 完整记录：换过执行器的几条会话按时间并成一条；旁注不进上下文；工具只剩「用过什么」一句；
//   ② 新起上下文四层顺序：人设 → 记忆 → 压缩摘要 → 最近原话 → 这一轮的话；续上的会话只在设定变了时补新版；
//   ③ 压缩：折较早的、留最近的（从一句输入开始），摘要固定五栏、带上重点；落切口 + 让每条会话行下一轮重建 +
//      对话里一条 `context.cut` 细线；完整记录一个字不改；不合格的摘要退回重写一次，再不行算失败，失败什么都不改；
//   ④ 自动：回合收口后水位过 85% 自动压一次，同一个水位只试一次，压过之后不再重复；起跑前补压；
//   ⑤ 瘦身：种下后跑够几轮、水位比视图多出一大截、缓存凉了（或水位已高）才让这一轮重建；
//   ⑥ 清空、手动压缩的接口和对话框里的 /compact /clear（回的是「上下文命令」，不是一条发出去的话；带附件 400；
//      没东西可清不落刀）；正在回答时 409；
//   ⑨ 切回用过的执行器：它的 CLI 会话缺了另一位期间的对话，改成重建；进度和代次按回合序号、不按时刻，回执迟到、
//      乱序、缺着对话又续上一轮、墙钟回拨都不会把别人说的话算成已交到；升级前的会话行说不清就重建；
//   ⑪ 旧库升级：种子表前几版（拿时刻记进度）整表作废，可重复执行；切口表补「分隔线待补写」；
//   ⑩ 不带工具的模型调用没以 0 退出：吐出来的字不算数（除非调用方明说下游认得出残缺）；
//   ⑦ 搜聊天记录：主人按 id、Bot 用自己的回合凭证（MCP search_conversation），折进摘要的也搜得到；
//   ⑧ 删 Bot 时切口、种子一起删。
//
// 跑法（自带临时库）：
//   npm -w server run test:bot-context
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { removeTmpStage, requireTmpDb } from "./tmp-db.js";

const stage = mkdtempSync(join(tmpdir(), "navi-bot-context-"));
process.env.NAVI_DB ||= join(stage, "bot-context.db");
process.env.NAVI_BOTS_DIR = join(stage, "bots");
requireTmpDb("test-bot-context");

const { db, ensureSchema } = await import("../src/db/index.js");
const { botContextCuts, botContextSeeds, botContextTurns, sessions, sessionTurns, tasks } = await import("../src/db/schema.js");
const { eq } = await import("drizzle-orm");
const mode = await import("../src/auth/mode.js");
const { Hono } = await import("hono");
const { authGate } = await import("../src/auth/middleware.js");
const { resourceGate } = await import("../src/auth/resource-gate.js");
const { personalWriteGate } = await import("../src/auth/personal-gate.js");
const { botWriteGate } = await import("../src/bot/gate.js");
const { api } = await import("../src/routes.js");
const { bus } = await import("../src/bus.js");
const { claimOwnTurn, releaseTurn } = await import("../src/turn-lock.js");
const { sessionTranscriptPath, sessionTracePath } = await import("../src/transcript.js");
const { botById } = await import("../src/bot/registry.js");
const { botTurnFrame } = await import("../src/bot/turn.js");
const { estimateTokens, readConversation } = await import("../src/bot/context-record.js");
const { conversationLayers } = await import("../src/bot/context-view.js");
const { runToolless } = await import("../src/toolless-run.js");
const { compactingOf, recordSeed } = await import("../src/bot/context-store.js");
const { createClient } = await import("../src/db/node-sqlite-client.js");
const { ensureBotsSchema } = await import("../src/db/schema-bots.js");
const { parseSummary, setBotSummarizerForTest, splitFold } = await import("../src/bot/context-compact.js");
const { autoCompactDue, prepareBotTurn, startBotContextWatch } = await import("../src/bot/context-turn.js");
const { NAVI_MCP_TOOLS } = await import("@navi/shared/mcp");
const { parseSessionOutput } = await import("@navi/shared/session-output");

await ensureSchema();
await mode.setInstanceMode("single", stage);

const app = new Hono();
app.use("*", authGate());
app.use("/api/*", resourceGate());
app.use("/api/*", botWriteGate());
app.use("/api/*", personalWriteGate());
app.route("/api", api);

type Reply = { status: number; body: Record<string, unknown>; list: Record<string, unknown>[]; text: string };
const call = async (path: string, method: string, headers: Record<string, string> = {}, body?: unknown): Promise<Reply> => {
  const res = await app.fetch(new Request(`http://127.0.0.1:4317${path}`, {
    method, headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  const text = await res.text();
  let parsed: unknown = {};
  try { parsed = JSON.parse(text); } catch { /* 不是 JSON */ }
  return {
    status: res.status, text,
    body: Array.isArray(parsed) ? {} : parsed as Record<string, unknown>,
    list: Array.isArray(parsed) ? parsed as Record<string, unknown>[] : [],
  };
};
const waitFor = async (what: string, ready: () => Promise<boolean>) => {
  for (let i = 0; i < 300; i += 1) {
    if (await ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`等不到：${what}`);
};
const settle = async (botId: string) => {
  for (let i = 0; i < 200 && compactingOf(botId); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  await new Promise((resolve) => setTimeout(resolve, 10));
};

// ── 夹具：一个 Bot，两条会话（先 claude、后换 codex），每轮一问一答 ─────────────────────
const created = await call("/api/bots", "POST", {}, { name: "小管家", persona: "说话简短，用中文。", executor: { agentType: "claude" } });
assert.equal(created.status, 201, created.text);
const botId = String(created.body.id);
const taskId = String(created.body.taskId);
const base = Date.now() - 3 * 3600_000;
const iso = (minute: number) => new Date(base + minute * 60_000).toISOString();
let seq = 0;

type Turn = { minute: number; user: string; reply: string; tools?: string[] };
function writeSession(sessionId: string, agent: string, turns: Turn[], extra = ""): void {
  const md: string[] = [];
  const trace: string[] = [];
  for (const turn of turns) {
    const at = iso(turn.minute);
    const replyAt = new Date(Date.parse(at) + 1000).toISOString();
    md.push(`\x1e${JSON.stringify({ t: "user", agent, text: turn.user, at, seq: seq++, turnStartedAt: at })}`);
    md.push(`\x1e${JSON.stringify({ t: "agent", at: replyAt, seq: seq++, turnStartedAt: at })}`, turn.reply);
    md.push(`\x1e${JSON.stringify({ t: "agentEnd", at: replyAt })}`);
    for (const tool of turn.tools ?? []) trace.push(JSON.stringify({ at: replyAt, turnStartedAt: at, event: { kind: "tool", name: "Read", detail: tool } }));
  }
  const path = sessionTranscriptPath(taskId, sessionId);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${md.join("\n")}\n${extra}`);
  writeFileSync(sessionTracePath(taskId, sessionId), trace.length ? `${trace.join("\n")}\n` : "");
}
const filler = (label: string) => `${label}：${"这是一段比较长的说明文字，用来把对话撑到需要压缩的长度。".repeat(40)}`;

// claude 那条：第 0～29 分钟 15 轮；codex 那条：第 31～59 分钟 15 轮（换过执行器）。中间夹一条旁注。
const claudeTurns: Turn[] = Array.from({ length: 15 }, (_, i) => ({
  minute: i * 2, user: i === 0 ? "记住：项目代号叫「青鸟」，任务号 T-9527。" : filler(`第${i}问`), reply: filler(`第${i}答`),
  tools: i === 1 ? ["/repo/secret-result.ts"] : undefined,
}));
const codexTurns: Turn[] = Array.from({ length: 15 }, (_, i) => ({
  minute: 31 + i * 2, user: i === 14 ? "最后一个问题：现在进行到哪了？" : filler(`第${15 + i}问`), reply: filler(`第${15 + i}答`),
}));
const aside = `\x1e${JSON.stringify({ t: "system", agent: "claude", text: "审查已预约（旁注，不进上下文）", at: iso(29.5), aside: true, notice: { kind: "receipt" } })}\n`;
writeSession("s-claude", "claude", claudeTurns, aside);
writeSession("s-codex", "codex", codexTurns);
const sessionRow = (id: string, agentType: string, started: number, ended: number) => ({
  id, taskId, role: "single", agentType, executor: agentType, cliSessionId: `cli-${id}`,
  startedAt: iso(started), turnStartedAt: iso(ended), endedAt: iso(ended), exitStatus: 0,
});
await db.insert(sessions).values([sessionRow("s-claude", "claude", 0, 29), sessionRow("s-codex", "codex", 31, 59)] as never);
const originalClaudeMd = readFileSync(sessionTranscriptPath(taskId, "s-claude"), "utf8");

// ── ① 完整记录 ─────────────────────────────────────────────────────────────
const entries = await readConversation(taskId);
assert.equal(entries.length, 60, "两条会话 30 轮一问一答都在，旁注不在");
assert.equal(entries[0]!.text, "记住：项目代号叫「青鸟」，任务号 T-9527。");
assert.equal(entries.at(-1)!.speaker, "bot");
assert.ok(entries.every((entry, i) => i === 0 || entries[i - 1]!.at <= entry.at), "按时间排好");
assert.ok(!entries.some((entry) => entry.text.includes("旁注")), "时间线旁注不进上下文");
assert.deepEqual(entries[3]!.tools, ["Read /repo/secret-result.ts"], "工具挂在那一回合 Bot 的段上，只有调用没有返回");

// ── ② 新起上下文四层；续上的会话只在设定变了时补 ─────────────────────────────────
const bot = (await botById(botId))!;
{
  const frame = await botTurnFrame(bot, "claude", { fresh: true, sessionId: "s-claude", turnToken: "tok-context" });
  const prompt = frame.brief + frame.history;
  const order = ["【你是谁】", "【人设】", "说话简短", "【上下文】", "【对话上下文】", "<recent-conversation>", "记住：项目代号", "最后一个问题", "以下是这一轮的新消息"];
  const positions = order.map((needle) => prompt.indexOf(needle));
  assert.ok(positions.every((at) => at >= 0), `每一层都在：${order.filter((_, i) => positions[i]! < 0)}`);
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, "顺序：人设 → 记忆位置 → 摘要 → 最近原话 → 这一轮");
  assert.ok(!prompt.includes("<conversation-summary>"), "还没压缩过就没有摘要层");
  assert.ok(prompt.includes("用过的工具：Read /repo/secret-result.ts"), "工具只剩一句");
  assert.ok(prompt.includes("search_conversation"), "告诉它能搜聊天记录");
  assert.ok(frame.accepted, "新上下文要记种子");
  await frame.accepted!("s-claude");
  const resumed = await botTurnFrame(bot, "claude", { fresh: false, sessionId: "s-claude", turnToken: "tok-context" });
  assert.equal(resumed.brief + resumed.history, "", "设定没变，续上的会话什么都不补");
  assert.equal((await call(`/api/bots/${botId}`, "PATCH", {}, { persona: "说话更简短。" })).status, 200);
  const changed = await botTurnFrame((await botById(botId))!, "claude", { fresh: false, sessionId: "s-claude", turnToken: "tok-context" });
  assert.ok(changed.brief.startsWith("【你的设定或记忆有更新"), "人设改了，续上的会话补一份新版");
  assert.ok(changed.brief.includes("说话更简短。") && !changed.history, changed.brief);
  await changed.accepted!("s-claude");
  const seed = (await db.select().from(botContextSeeds).where(eq(botContextSeeds.sessionId, "s-claude")))[0]!;
  assert.ok(seed.standingHash && seed.seededAt, "补新版只换指纹");
}

// ── ③ 压缩的纯逻辑 ─────────────────────────────────────────────────────────
{
  const { fold, keep } = splitFold(entries);
  assert.ok(fold.length > 0 && keep.length > 0 && fold.length + keep.length === entries.length);
  assert.equal(keep[0]!.speaker, "user", "留下的那段从一句输入开始，问和答不拆开");
  assert.ok(fold.at(-1)!.at < keep[0]!.at);
  const good = "前言不要\n## 目标\n- 「青鸟」\n## 未交代完的事\n## 进行中\n无\n## 已定决定\n- 用中文\n## 关键编号\nT-9527\n";
  const parsed = parseSummary(good);
  assert.ok(parsed.startsWith("## 目标\n- 「青鸟」") && parsed.includes("## 未交代完的事\n（无）"), parsed);
  assert.throws(() => parseSummary("## 目标\n x\n## 进行中\n"), /缺了这几栏/);
  assert.throws(() => parseSummary("## 目标\n## 进行中\n## 未交代完的事\n## 已定决定\n## 关键编号\n"), /顺序/);
  // 最新一段自己就超了预算（贴了一大段日志）：掐到预算以内，整份上下文仍有上限。
  const huge = { ...entries.at(-1)!, text: `开头${"日志行 error at line 42\n".repeat(20_000)}结尾` };
  const layers = conversationLayers(null, [huge], 5_000);
  assert.ok(estimateTokens(layers) < 5_500, `掐完 ${estimateTokens(layers)}`);
  assert.ok(layers.includes("开头") && layers.includes("结尾") && layers.includes("中间省略"), "掐头留尾、说明省略了");
}

// ── ⑩ 不带工具的模型调用：没正常退出，吐出来的字不算数 ─────────────────────────
{
  const exiting = (exitStatus: number) => ({
    type: "codex",
    run: () => ({
      events: (async function* () {
        yield { kind: "text", text: "## 目标\n写到一半" };
        yield { kind: "done", exitStatus };
      })(),
      kill() {},
    }),
  }) as never;
  const run = (exitStatus: number, acceptUncleanExit?: boolean) => runToolless({
    executor: exiting(exitStatus), prompt: "p", cwd: stage, env: {}, kind: "test", label: "测试", name: "替身",
    timeoutMs: 10_000, maxChars: 10_000, acceptUncleanExit,
  });
  await assert.rejects(run(1), /没正常结束（1）/, "缺省：非零退出整份作废");
  assert.equal(await run(0), "## 目标\n写到一半");
  assert.equal(await run(1, true), "## 目标\n写到一半", "调用方明说下游认得出残缺才放宽");
}

// ── 摘要替身 ────────────────────────────────────────────────────────────────
const prompts: string[] = [];
let script: Array<string | Error> = [];
const SUMMARY = "## 目标\n用户在做「青鸟」\n## 未交代完的事\n（无）\n## 进行中\n（无）\n## 已定决定\n用中文\n## 关键编号\nT-9527";
setBotSummarizerForTest(() => async (prompt) => {
  prompts.push(prompt);
  const next = script.shift() ?? SUMMARY;
  if (next instanceof Error) throw next;
  return next;
});

// ── ⑥ 正在回答时压缩、清空都 409 ───────────────────────────────────────────
{
  const owner = claimOwnTurn(taskId)!;
  assert.equal((await call(`/api/bots/${botId}/context/compact`, "POST", {}, {})).status, 409, "回合锁被占着（正在回答）");
  assert.equal((await call(`/api/bots/${botId}/context/clear`, "POST", {}, {})).status, 409);
  releaseTurn(taskId, owner);
  assert.equal((await call(`/api/bots/${botId}/context/compact`, "POST", {}, { focus: "x".repeat(201) })).status, 400, "重点限 200 字");
}

// ── ③ 失败不改任何东西 ─────────────────────────────────────────────────────
{
  script = ["胡说八道", "还是胡说"];
  const reply = await call(`/api/bots/${botId}/context/compact`, "POST", {}, {});
  assert.equal(reply.status, 202, reply.text);
  await settle(botId);
  assert.equal(prompts.length, 2, "不合格退回重写一次");
  assert.ok(prompts[1]!.includes("上一次的输出不合格"), "重写时告诉它哪里不合格");
  assert.equal((await db.select().from(botContextCuts)).length, 0, "失败不落切口");
  assert.ok((await db.select().from(sessions).where(eq(sessions.taskId, taskId))).every((row) => !row.contextRebuildAt), "失败不标重建");
  assert.equal(readFileSync(sessionTranscriptPath(taskId, "s-claude"), "utf8"), originalClaudeMd);
  const view = await call(`/api/bots/${botId}/context`, "GET");
  assert.match(String((view.body.failure as { error: string }).error), /两次都不合格/);
  const alert = parseSessionOutput(readFileSync(sessionTranscriptPath(taskId, "s-codex"), "utf8")).at(-1)!;
  assert.ok(alert.kind === "system" && alert.text.includes("压缩没成功") && alert.text.includes("都没动"), alert.text);
}

// ── ③ 手动压缩成功 ─────────────────────────────────────────────────────────
{
  prompts.length = 0;
  script = [];
  const reply = await call(`/api/bots/${botId}/context/compact`, "POST", {}, { focus: "青鸟的进度" });
  assert.equal(reply.status, 202, reply.text);
  assert.deepEqual([reply.body.started, reply.body.contextCommand, reply.body.pending], [false, "compact", true], "回的是上下文命令");
  await settle(botId);
  const cuts = await db.select().from(botContextCuts);
  assert.equal(cuts.length, 1, JSON.stringify((await call(`/api/bots/${botId}/context`, "GET")).body));
  const cut = cuts[0]!;
  assert.equal(cut.kind, "compact");
  assert.equal(cut.trigger, "manual");
  assert.equal(cut.focus, "青鸟的进度");
  assert.equal(cut.summary, parseSummary(SUMMARY));
  assert.ok(prompts[0]!.includes("「青鸟的进度」") && prompts[0]!.includes("记住：项目代号叫「青鸟」"), "重点、要折的原话都在提示词里");
  assert.ok(!prompts[0]!.includes("最后一个问题"), "最近原话不进摘要");
  for (const section of ["## 目标", "## 未交代完的事", "## 进行中", "## 已定决定", "## 关键编号"]) assert.ok(prompts[0]!.includes(section));
  assert.ok((await db.select().from(sessions).where(eq(sessions.taskId, taskId))).every((row) => !!row.contextRebuildAt), "每条会话行下一轮都重建");
  assert.ok(readFileSync(sessionTranscriptPath(taskId, "s-claude"), "utf8").startsWith(originalClaudeMd), "完整记录一个字不改");
  const marker = parseSessionOutput(readFileSync(sessionTranscriptPath(taskId, "s-codex"), "utf8")).at(-1)!;
  assert.ok(marker.kind === "system" && marker.aside && marker.notice?.kind === "context.cut", JSON.stringify(marker));
  assert.deepEqual(marker.notice, { kind: "context.cut", cut: "compact", trigger: "manual", focus: "青鸟的进度" });
  // 重建出来的上下文：摘要 + 最近原话，折掉的那些不在了；换了执行器（codex 头一回）也一样接得上。
  const frame = await botTurnFrame((await botById(botId))!, "codex", { fresh: true, sessionId: "s-codex", turnToken: "tok-context" });
  assert.ok(frame.history.includes("<conversation-summary>") && frame.history.includes("用户在做「青鸟」"));
  assert.ok(frame.history.indexOf("</conversation-summary>") < frame.history.indexOf("<recent-conversation>"), "摘要在最近原话前面");
  assert.ok(!frame.history.includes("记住：项目代号") && frame.history.includes("最后一个问题"), "折掉的不在，最近的在");
  const view = await call(`/api/bots/${botId}/context`, "GET");
  assert.equal(view.body.failure, null, "成功一次就清掉失败记录");
  assert.equal((view.body.summary as { trigger: string }).trigger, "manual");
}

// ── ⑦ 搜聊天记录 ───────────────────────────────────────────────────────────
{
  const hits = await call(`/api/bots/${botId}/history?q=${encodeURIComponent("青鸟 T-9527")}`, "GET");
  assert.equal(hits.status, 200, hits.text);
  assert.equal(hits.list.length, 1);
  assert.equal(hits.list[0]!.inContext, false, "折进摘要的原话照样搜得到，并标明不在上下文里");
  assert.equal(hits.list[0]!.speaker, "user");
  assert.deepEqual(hits.list[0]!.record, { sessionId: "s-claude", seq: 0, turnStartedAt: iso(0) }, "主人搜到的带出处：页面按它落回那一句");
  const recent = await call(`/api/bots/${botId}/history?q=${encodeURIComponent("最后一个问题")}`, "GET");
  assert.equal(recent.list[0]!.inContext, true);
  await db.update(tasks).set({ status: "running", activeTurnToken: "tok" }).where(eq(tasks.id, taskId));
  const asBot = { "x-navi-source-task-id": taskId, "x-navi-turn-token": "tok" };
  const self = await call(`/api/bots/self/history?q=${encodeURIComponent("T-9527")}`, "GET", asBot);
  assert.equal(self.status, 200, self.text);
  assert.equal(self.list.length, 1, "Bot 用自己的回合凭证搜得到");
  assert.equal(self.list[0]!.record, undefined, "Bot 自己搜的不带出处");
  assert.equal((await call(`/api/bots/${botId}/history?q=x`, "GET", asBot)).status, 404, "按 id 的那条只给主人");
  assert.equal((await call(`/api/bots/${botId}/context/clear`, "POST", asBot, {})).status, 403, "回合凭证不能清空");
  await db.update(tasks).set({ status: "done", activeTurnToken: null }).where(eq(tasks.id, taskId));
  assert.equal((await call("/api/bots/self/history?q=x", "GET")).status, 404, "不是 Bot 的回合用不了 self");
  assert.ok((NAVI_MCP_TOOLS as readonly string[]).includes("search_conversation"));
}

// ── ④ 自动压缩：收口后水位过 85% 压一次；同一个水位只试一次 ─────────────────────
{
  // 上一刀让会话行都标了重建：重建那一轮成功收口后标记会了结、报新水位。这里直接模拟那一轮。
  const after = (minute: number) => ({ contextRebuildAt: null, contextUsed: 180_000, contextWindow: 200_000, endedAt: iso(minute), turnStartedAt: iso(minute) });
  writeSession("s-codex", "codex", [...codexTurns, ...Array.from({ length: 14 }, (_, i) => ({ minute: 70 + i, user: filler(`后来第${i}问`), reply: filler(`后来第${i}答`) }))]);
  await db.update(sessions).set({ ...after(200), endedAt: new Date().toISOString() }).where(eq(sessions.id, "s-codex"));
  await db.update(sessions).set({ contextRebuildAt: null }).where(eq(sessions.id, "s-claude"));
  const due = await autoCompactDue((await botById(botId))!);
  assert.ok(due && due.ratio === 0.9, JSON.stringify(due));
  prompts.length = 0;
  startBotContextWatch();
  bus.publish({ type: "task.status", taskId, status: "done", updatedAt: new Date().toISOString() });
  await waitFor("收口后自动压缩落刀", async () => (await db.select().from(botContextCuts)).length === 2);
  const cuts = await db.select().from(botContextCuts);
  assert.equal(cuts.length, 2, "收口后自动压了一次");
  const latest = cuts.sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1)!;
  assert.equal(latest.trigger, "auto");
  assert.ok(prompts[0]!.includes("用户在做「青鸟」"), "已有摘要并进新摘要");
  assert.equal(await autoCompactDue((await botById(botId))!), null, "压过了（标了重建）就不再到点");
  const marker = parseSessionOutput(readFileSync(sessionTranscriptPath(taskId, "s-codex"), "utf8")).at(-1)!;
  assert.ok(marker.kind === "system" && marker.text.includes("约 90%，自动压缩"), marker.text);

  // 同一个水位失败了不在原地重试：起跑前的补压也不再试。
  await db.update(sessions).set(after(300)).where(eq(sessions.id, "s-codex"));
  writeSession("s-codex", "codex", [...codexTurns, ...Array.from({ length: 30 }, (_, i) => ({ minute: 100 + i, user: filler(`再后来第${i}问`), reply: filler(`再后来第${i}答`) }))]);
  script = [new Error("模型上游连不上"), new Error("模型上游连不上")];
  prompts.length = 0;
  bus.publish({ type: "task.status", taskId, status: "done", updatedAt: new Date().toISOString() });
  await waitFor("自动压缩试过一次", async () => prompts.length > 0 && !compactingOf(botId));
  await settle(botId);
  assert.equal(prompts.length, 1, "调用本身失败就不重写");
  assert.equal((await db.select().from(botContextCuts)).length, 2, "失败不落切口");
  await prepareBotTurn((await botById(botId))!, "codex");
  assert.equal(prompts.length, 1, "同一个水位起跑前不再补试");
  // 报了新水位（又跑了一轮）才再试，这次在起跑前补上。
  await db.update(sessions).set(after(301)).where(eq(sessions.id, "s-codex"));
  script = [];
  // 这一次对话里的分隔线写不上（会话记录只读）：压缩照样落库，但照实记成这一次的问题。
  const codexMd = sessionTranscriptPath(taskId, "s-codex");
  chmodSync(codexMd, 0o444);
  try {
    await prepareBotTurn((await botById(botId))!, "codex");
  } finally {
    chmodSync(codexMd, 0o644);
  }
  assert.equal((await db.select().from(botContextCuts)).length, 3, "新水位在起跑前补压");
  const view = await call(`/api/bots/${botId}/context`, "GET");
  assert.match(String((view.body.failure as { error: string } | null)?.error), /分隔线没写上/, "分隔线写失败不当作完全成功");
  const unmarked = (await db.select().from(botContextCuts)).filter((cut) => cut.markerPending);
  assert.equal(unmarked.length, 1, "记在切口上（不是内存里），重启也不丢");
  // 下一轮起跑前补写，标明是补记。
  await prepareBotTurn((await botById(botId))!, "codex");
  const replayed = parseSessionOutput(readFileSync(codexMd, "utf8")).at(-1)!;
  assert.ok(replayed.kind === "system" && replayed.notice?.kind === "context.cut" && replayed.text.startsWith("（补记"), JSON.stringify(replayed));
  assert.equal((await db.select().from(botContextCuts)).filter((cut) => cut.markerPending).length, 0);
  assert.equal((await call(`/api/bots/${botId}/context`, "GET")).body.failure, null, "补写上了就不再报");
}

// ── ⑤ 瘦身 ────────────────────────────────────────────────────────────────
{
  const reset = async (patch: Record<string, unknown>) => {
    await db.delete(sessionTurns);
    await db.update(sessions).set({ contextRebuildAt: null, cliSessionId: "cli-c", contextWindow: 200_000, ...patch }).where(eq(sessions.id, "s-claude"));
  };
  const turnsAfter = async (n: number, since: string) => {
    for (let i = 0; i < n; i += 1) {
      const at = new Date(Date.parse(since) + (i + 1) * 1000).toISOString();
      await db.insert(sessionTurns).values({ id: `turn-${i}`, sessionId: "s-claude", taskId, startedAt: at, endedAt: at } as never);
    }
  };
  const rebuilt = async () => !!(await db.select().from(sessions).where(eq(sessions.id, "s-claude")))[0]!.contextRebuildAt;
  const seeded = new Date(Date.now() - 3600_000).toISOString();
  await recordSeed(botId, "s-claude", { hash: "whatever", covered: 1_000_000, seq: 1_000_000 }, true);
  // 对话进度交到了 codex 最近一轮之后（⑨ 单独钉「没交到」的情况）。
  await db.update(botContextSeeds).set({ seededAt: seeded }).where(eq(botContextSeeds.sessionId, "s-claude"));
  const coldEnd = new Date(Date.now() - 10 * 60_000).toISOString();

  await reset({ contextUsed: 120_000, endedAt: coldEnd });
  await turnsAfter(3, seeded);
  await prepareBotTurn((await botById(botId))!, "claude");
  assert.equal(await rebuilt(), true, "跑够三轮、工具往返撑大了水位、缓存凉了：这一轮重建");

  await reset({ contextUsed: 120_000, endedAt: coldEnd });
  await turnsAfter(2, seeded);
  await prepareBotTurn((await botById(botId))!, "claude");
  assert.equal(await rebuilt(), false, "种下之后才跑两轮，不折腾");

  await reset({ contextUsed: 80_000, endedAt: new Date().toISOString() });
  await turnsAfter(5, seeded);
  await prepareBotTurn((await botById(botId))!, "claude");
  assert.equal(await rebuilt(), false, "缓存还热、水位不高：续上旧会话更省");

  await reset({ contextUsed: 130_000, endedAt: new Date().toISOString() });
  await turnsAfter(5, seeded);
  await prepareBotTurn((await botById(botId))!, "claude");
  assert.equal(await rebuilt(), true, "缓存虽热，水位过了 60%：瘦身好过等着压缩");

  await reset({ contextUsed: 30_000, endedAt: coldEnd });
  await turnsAfter(5, seeded);
  await prepareBotTurn((await botById(botId))!, "claude");
  assert.equal(await rebuilt(), false, "水位跟视图差不多，没什么可瘦的");
}

// ── ⑨ 切回用过的执行器：缺了另一位期间的对话就重建 ───────────────────────────────
{
  const rebuilt = async () => !!(await db.select().from(sessions).where(eq(sessions.id, "s-claude")))[0]!.contextRebuildAt;
  const seedNow = async () => (await db.select().from(botContextSeeds).where(eq(botContextSeeds.sessionId, "s-claude"))).at(0);
  const check = async () => {
    await db.update(sessions).set({ contextRebuildAt: null, contextUsed: 30_000, endedAt: new Date().toISOString() }).where(eq(sessions.id, "s-claude"));
    await prepareBotTurn((await botById(botId))!, "claude");
    return rebuilt();
  };
  const frameOf = async (agent: "claude" | "codex", fresh: boolean) =>
    botTurnFrame((await botById(botId))!, agent, { fresh, sessionId: agent === "claude" ? "s-claude" : "s-codex", turnToken: "tok-context" });
  // 升级前留下的会话行：没有种子、没有回合序号。说不清 claude 交到了哪，codex 有过回合 → 重建（缓存热、水位低，
  // 不会因瘦身重建）。
  await db.delete(botContextSeeds);
  await db.delete(botContextTurns);
  assert.equal(await check(), true, "说不清交到了哪：别人有过回合就重建");
  const fresh = await frameOf("claude", true);
  assert.ok(fresh.history.includes("再后来第29答"), "重建出来的上下文带上 codex 那几轮");
  await fresh.accepted("s-claude");
  assert.equal(await check(), false, "整份交过去了：升级前的回合都早于它，接着续");

  // claude → codex → 切回 claude：codex 拿到输入（分配了更大的序号）就算说过话。
  await frameOf("codex", false);
  assert.equal(await check(), true, "codex 期间说的话 claude 的会话里没有：这一轮重建");
  await (await frameOf("claude", true)).accepted("s-claude");
  assert.equal(await check(), false);

  // 回执迟到：拼好输入之后、回执落定之前，codex 又说了话（周一改周五）。迟到的回执只确认它那份输入。
  const late = await frameOf("claude", false);
  await frameOf("codex", false);
  await late.accepted("s-claude");
  assert.equal(await check(), true, "回执之前 codex 说的话没交到：切回 claude 照样重建");

  // 缺着对话时又续上了一轮（起跑前那一道没拦下来）：收下的输入不带那段对话，进度不能往前挪。
  const gap = (await seedNow())!.coveredSeq;
  await (await frameOf("claude", false)).accepted("s-claude");
  assert.equal((await seedNow())!.coveredSeq, gap, "续上一份不带缺口的输入，不算补上了");
  assert.equal(await check(), true, "缺口还在：下一轮照样重建");

  // 乱序：更新的一份（重建那一轮）先落定，更早拼装的那份回执后到，不能把种子盖回旧的。
  const older = await frameOf("claude", false);
  const newer = await frameOf("claude", true);
  await newer.accepted("s-claude");
  const kept = await seedNow();
  await older.accepted("s-claude");
  assert.deepEqual(await seedNow(), kept, "更早拼装的回执后到：作废");
  assert.equal(await check(), false, "交到了最新，接着续");
  // 跟墙钟无关：会话行上的时刻往回拨，判据不变。
  await db.update(sessions).set({ turnStartedAt: iso(-1000) }).where(eq(sessions.id, "s-codex"));
  await frameOf("codex", false);
  assert.equal(await check(), true, "codex 的时刻比 claude 早，回合序号照样更大：重建");
}

// ── ⑪ 旧库升级：种子表前几版拿时刻记进度，整表作废；切口表补分隔线待补写的列 ──────────────
{
  for (const [name, columns] of [
    ["seeds-4", "session_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, standing_hash TEXT NOT NULL, seeded_at TEXT NOT NULL"],
    ["seeds-5", "session_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, standing_hash TEXT NOT NULL, seeded_at TEXT NOT NULL, covered_at TEXT NOT NULL"],
    ["seeds-6", "session_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, standing_hash TEXT NOT NULL, seeded_at TEXT NOT NULL, covered_at TEXT NOT NULL DEFAULT '', frame_at TEXT NOT NULL DEFAULT ''"],
  ] as const) {
    const old = createClient({ url: join(stage, `${name}.db`) });
    const values = columns.split(",").length === 4 ? "'s-old', 'b-old', 'h', 't'" : columns.split(",").length === 5 ? "'s-old', 'b-old', 'h', 't', 't'" : "'s-old', 'b-old', 'h', 't', 't', ''";
    // 账本触发器挂在主库的这几张表上（schema-bots.ts LEDGER_TRIGGERS），老库里本来就有：只建出它们的壳。
    await old.executeMultiple(`
      CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT, title TEXT, status TEXT, done_seq INTEGER, failed_at TEXT, dispatched_by TEXT,
        question TEXT, question_options TEXT, question_items TEXT);
      CREATE TABLE free_review_runs (id TEXT PRIMARY KEY, task_id TEXT, status TEXT, current_round INTEGER, retry_limit INTEGER, target_kind TEXT);
      CREATE TABLE scheduled_messages (id TEXT PRIMARY KEY, task_id TEXT, text TEXT, origin TEXT, status TEXT, delivering_since TEXT);
      CREATE TABLE bot_context_seeds (${columns});
      INSERT INTO bot_context_seeds VALUES (${values});
      CREATE TABLE bot_context_cuts (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, kind TEXT NOT NULL, trigger TEXT NOT NULL, focus TEXT,
        summary TEXT, through_at TEXT NOT NULL, folded INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      INSERT INTO bot_context_cuts VALUES ('c-old', 'b-old', 'clear', 'manual', NULL, NULL, 't', 1, 't');
    `);
    await ensureBotsSchema(old);
    await ensureBotsSchema(old);
    const names = async (table: string) => (await old.execute(`PRAGMA table_info(${table});`)).rows.map((row) => String((row as Record<string, unknown>).name));
    assert.deepEqual(await names("bot_context_seeds"), ["session_id", "bot_id", "standing_hash", "seeded_at", "covered_seq", "frame_seq"], name);
    assert.equal((await old.execute("SELECT count(*) AS n FROM bot_context_seeds;")).rows[0]!.n, 0, `${name}：老种子证明不了交到了哪，作废`);
    assert.ok((await names("bot_context_turns")).includes("seq"));
    const cut = (await old.execute("SELECT marker_pending FROM bot_context_cuts WHERE id = 'c-old';")).rows[0] as Record<string, unknown>;
    assert.equal(cut.marker_pending, 0, "老切口当作分隔线已写上");
    old.close();
  }
}

// ── ⑥ 清空、对话框里的命令 ─────────────────────────────────────────────────
{
  const deferred = await call(`/api/tasks/${taskId}/reply`, "POST", {}, { text: "/clear", sendAt: new Date(Date.now() + 60_000).toISOString() });
  assert.equal(deferred.status, 400, deferred.text);
  const attached = await call(`/api/tasks/${taskId}/reply`, "POST", {}, { text: "/compact", attachments: ["a.png"] });
  assert.equal(attached.status, 400, "命令不发给模型，附件没处去：拒掉，不静默丢");
  const cleared = await call(`/api/tasks/${taskId}/reply`, "POST", {}, { text: "/clear" });
  assert.equal(cleared.status, 200, cleared.text);
  assert.deepEqual([cleared.body.started, cleared.body.contextCommand, cleared.body.pending, cleared.body.text], [false, "clear", false, "上下文已清空"],
    "回的是上下文命令，页面不把它画成一条发出去的话");
  const cut = (await db.select().from(botContextCuts)).sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1)!;
  assert.equal(cut.kind, "clear");
  assert.equal(cut.summary, null);
  const frame = await botTurnFrame((await botById(botId))!, "claude", { fresh: true, sessionId: "s-claude", turnToken: "tok-context" });
  assert.ok(frame.history.startsWith("【上下文已清空】"), frame.history.slice(0, 80));
  assert.ok(!frame.history.includes("<conversation-summary>") && !frame.history.includes("<recent-conversation>"), "清空之后摘要、原话都不带");
  assert.ok(frame.brief.includes("【你是谁】"), "人设照带");
  const marker = parseSessionOutput(readFileSync(sessionTranscriptPath(taskId, "s-codex"), "utf8")).at(-1)!;
  assert.deepEqual(marker.kind === "system" && marker.notice, { kind: "context.cut", cut: "clear", trigger: "manual" });
  const cutsBefore = (await db.select().from(botContextCuts)).length;
  const linesBefore = readFileSync(sessionTranscriptPath(taskId, "s-codex"), "utf8");
  const again = await call(`/api/tasks/${taskId}/reply`, "POST", {}, { text: "/new" });
  assert.equal(again.status, 200, again.text);
  assert.match(String(again.body.text), /本来就没有/);
  assert.equal((await db.select().from(botContextCuts)).length, cutsBefore, "没东西可清：不落刀，也不多一条细线");
  assert.equal(readFileSync(sessionTranscriptPath(taskId, "s-codex"), "utf8"), linesBefore);
  // 清空之后说的话照常进最近原话。
  const later = new Date(Date.now() + 1000).toISOString();
  writeFileSync(sessionTranscriptPath(taskId, "s-claude"),
    `${readFileSync(sessionTranscriptPath(taskId, "s-claude"), "utf8")}\x1e${JSON.stringify({ t: "user", agent: "claude", text: "清空之后的新话题", at: later })}\n`);
  const after = await botTurnFrame((await botById(botId))!, "claude", { fresh: true, sessionId: "s-claude", turnToken: "tok-context" });
  assert.ok(after.history.includes("清空之后的新话题") && !after.history.includes("最后一个问题"), after.history);
  // 先开的那条会话行（claude）里说了最新的一句：最后一句按说话时刻跨会话比，不按会话行的先后。
  const lastLine = await call(`/api/bots/${botId}/last-line`, "GET");
  assert.equal(lastLine.status, 200, lastLine.text);
  assert.equal(lastLine.body.text, "清空之后的新话题", lastLine.text);
  assert.equal(lastLine.body.speaker, "user");
  const empty = await call(`/api/tasks/${taskId}/reply`, "POST", {}, { text: "/compact" });
  assert.equal(empty.status, 202, empty.text);
  await settle(botId);
  const last = parseSessionOutput(readFileSync(sessionTranscriptPath(taskId, "s-codex"), "utf8")).at(-1)!;
  assert.ok(last.kind === "system" && last.text.includes("没有可压缩的较早对话"), "可折的没有就照实说");
}

// ── ⑧ 删 Bot：切口、种子一起删 ───────────────────────────────────────────────
{
  const deleted = await call(`/api/bots/${botId}`, "DELETE");
  assert.equal(deleted.status, 200, deleted.text);
  assert.equal((await db.select().from(botContextCuts)).length, 0);
  assert.equal((await db.select().from(botContextSeeds)).length, 0);
}

setBotSummarizerForTest(null);
await removeTmpStage(stage);
console.log("test-bot-context: ok");
process.exit(0);
