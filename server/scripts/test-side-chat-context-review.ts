// 侧聊历史整理的审查回归：停止的文案与状态、后台硬超时、慢回复的历史顺序、失败/停止回复在上下文里的中性归属、
// 旧错误归属条目的启动修复。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { mock } from "node:test";
import { eq } from "drizzle-orm";
import type { ChatMember } from "@navi/shared/chat";

const stage = mkdtempSync(join(tmpdir(), "navi-side-chat-review-"));
process.env.NAVI_DB = join(stage, "test.db");
process.env.NAVI_RUNS_DIR = join(stage, "runs");
const { db, dbClient, ensureSchema } = await import("../src/db/index.js");
const { projects, tasks, chatRooms, chatMessages, chatContextEntries, chatSummaries } = await import("../src/db/schema.js");
const { ChatService, roomMessages } = await import("../src/chat/service.js");
const { ChatContextManager } = await import("../src/chat/context.js");
const { captureChatHistory, captureChatSnapshot, readChatHistory, chatContextStatus } = await import("../src/chat/context-store.js");
const { contextMessage, estimateChatTokens } = await import("../src/chat/context-format.js");
const { setInstanceMode } = await import("../src/auth/mode.js");
await ensureSchema();
await setInstanceMode("single", stage);
const timestamp = "2026-09-01T00:00:00.000Z";
await db.insert(projects).values({ id: "project", name: "审查回归", repoPath: stage, createdAt: timestamp });
await db.insert(tasks).values({ id: "parent", projectId: "project", title: "主任务", body: "", mode: "single", createdAt: timestamp, updatedAt: timestamp });
const member: ChatMember = { id: "codex", name: "codex", agentType: "codex", executorId: null, model: null, reasoningEffort: null };
const policy = { inputTokens: 12000, backgroundTokens: 6000, recentTokens: 1500, summaryTokens: 500, batchTokens: 6000 };
const stoppedBody = "你已停止侧聊回复，主任务不受影响。已回传的消息仍以回执为准；发送新消息可继续。";
const stoppedContext = "你已停止历史整理；摘要和原文已保留，下次发消息时按需继续。";
const rooms: string[] = [];
let sequence = 0;
let calls = 0;
let inflight = 0;
const held = (signal: AbortSignal) => new Promise<never>((_resolve, reject) => {
  if (signal.aborted) reject(signal.reason);
  else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
});
const service = new ChatService(async (_member, _owner, _prompt, signal) => {
  calls++; inflight++;
  try { return await held(signal); }
  finally { inflight--; }
}, policy);
async function room(name: string, count = 0) {
  rooms.push(name);
  const row = (await db.insert(chatRooms).values({ id: name, name: "侧聊", projectId: "project", parentTaskId: "parent", members: JSON.stringify([member]), createdAt: timestamp }).returning())[0]!;
  for (let i = 0; i < count; i++) await db.insert(chatMessages).values({ id: `history-${++sequence}`, roomId: name, role: "user", author: "用户", body: "背景".repeat(400), createdAt: new Date(Date.parse(timestamp) + sequence * 100).toISOString() });
  return row;
}
async function eventually(check: () => Promise<boolean>, description: string) {
  for (let i = 0; i < 300; i++) { if (await check()) return; await delay(10); }
  throw new Error(`等待超时：${description}`);
}
const failures: string[] = [];
async function check(name: string, run: () => Promise<void>) {
  try { await run(); console.log(`✓ ${name}`); }
  catch (error) { failures.push(name); console.error(`✗ ${name}: ${error instanceof Error ? error.message : error}`); }
}

try {
  await check("F1: 前台历史整理途中停止，回复与整理状态都留下完整中文停止文案", async () => {
    const row = await room("stop-compaction", 20);
    const before = calls;
    await service.send(row, "请回答", `message-${++sequence}`, "用户");
    await eventually(async () => calls > before && (await chatContextStatus(row.id)).status === "compacting", "前台整理在跑");
    assert.equal(calls - before, 1, "只有整理在跑，回复还没开始");
    await service.stop(row.id);
    await eventually(async () => inflight === 0 && (await chatContextStatus(row.id)).status !== "compacting", "停止结算");
    await delay(30);
    const replies = (await roomMessages(row.id)).filter((message) => message.role === "agent");
    assert.deepEqual(replies.map((message) => ({ status: message.status, body: message.body })), [{ status: "stopped", body: stoppedBody }]);
    assert.equal((await chatContextStatus(row.id)).error, stoppedContext);
  });

  await check("F2: 从未整理过历史的短侧聊停止 running 回复，不伪造历史整理状态", async () => {
    const row = await room("short-stop");
    const before = calls;
    await service.send(row, "等待", `message-${++sequence}`, "用户");
    await eventually(async () => calls > before, "真正进入回复调用");
    await service.stop(row.id);
    await eventually(async () => inflight === 0, "短侧聊回复停止");
    await delay(30);
    assert.deepEqual(await chatContextStatus(row.id), { status: "idle", error: null, hasSummary: false });
    assert.equal((await roomMessages(row.id)).at(-1)!.body, stoppedBody);
  });

  await check("D2: 后台预压缩硬超时持久保留中文原因与原文，前台接手不透传 DOMException", async () => {
    const row = await room("timeout-compaction", 20);
    const cutoff = await captureChatHistory(row.id);
    const before = await readChatHistory(row.id, cutoff);
    let started = false;
    const manager = new ChatContextManager(async (_member, _owner, _prompt, signal) => { started = true; return held(signal); }, policy);
    const timeoutBody = "历史整理超时，已停止；摘要和原文已保留，下次发消息时按需继续。";
    const originalTimeout = AbortSignal.timeout;
    const timer = mock.method(AbortSignal, "timeout", (ms: number) => originalTimeout(ms === 300000 ? 50 : ms));
    try {
      const prewarm = manager.prewarm(row.id, member);
      await eventually(async () => (await chatContextStatus(row.id)).status === "stopped", "后台预压缩超时结算");
      await prewarm;
      assert.ok(started);
      assert.deepEqual(await chatContextStatus(row.id), { status: "stopped", error: timeoutBody, hasSummary: false });
      assert.deepEqual(await readChatHistory(row.id, cutoff), before);
      // 前台没有时钟：后台留下的 stopped 不会让它直接失败，而是归位 idle 重新整理，一直跑到
      // 用户停止为止。这里同时钉住「前台拿到的是中文停止文案，不是后台 timeout 的 DOMException」。
      const abort = new AbortController();
      const prepare = manager.prepare(row, member, cutoff, "默认取消验证", abort.signal);
      const rejected = assert.rejects(prepare, { message: "历史整理已停止；摘要和原文已保留，下次发消息时按需继续。" });
      await eventually(async () => (await chatContextStatus(row.id)).status === "compacting", "前台整理开始");
      await delay(100);
      assert.equal((await chatContextStatus(row.id)).status, "compacting", "超过后台超时时长仍在整理，前台不受时钟中断");
      abort.abort();
      await rejected;
      assert.equal((await chatContextStatus(row.id)).error, "历史整理已停止；摘要和原文已保留，下次发消息时按需继续。");
    } finally { timer.mock.restore(); }
  });

  await check("F3: 慢回复按原消息时间进入历史与摘要，后发消息不插队；尾部吃光预算时历史让路并说明", async () => {
    const row = await room("ordered");
    const messages = [
      { id: "order-a", role: "user", author: "用户", body: "FIRST-A", status: "done" },
      { id: "order-r", role: "agent", author: "codex", body: "REPLY-R", status: "running" },
      { id: "order-b", role: "user", author: "用户", body: "LATER-B", status: "done" },
    ];
    for (const [index, message] of messages.entries()) await db.insert(chatMessages).values({ ...message, roomId: row.id, createdAt: new Date(Date.parse(timestamp) + index * 1000).toISOString() });
    const waiting = await captureChatSnapshot(row.id);
    assert.deepEqual((await readChatHistory(row.id, waiting.cutoff)).messages.map((message) => JSON.parse(message.content).body), ["FIRST-A"]);
    assert.deepEqual(waiting.tail.map((message) => JSON.parse(message).body), ["LATER-B"]);
    const snapshotManager = new ChatContextManager(async () => { throw new Error("短历史不应触发模型调用"); }, policy);
    const beforeCompletion = await snapshotManager.prepare(row, member, waiting.cutoff, "当前请求 C", new AbortController().signal, waiting.tail);
    assert.ok(beforeCompletion.includes("LATER-B"));
    assert.ok(!beforeCompletion.includes("REPLY-R"));
    await db.update(chatMessages).set({ status: "done" }).where(eq(chatMessages.id, "order-r"));
    const history = await readChatHistory(row.id, await captureChatHistory(row.id));
    assert.deepEqual(history.messages.map((message) => JSON.parse(message.content).body), ["FIRST-A", "REPLY-R", "LATER-B"]);
    assert.equal(await snapshotManager.prepare(row, member, waiting.cutoff, "当前请求 C", new AbortController().signal, waiting.tail), beforeCompletion);
    const notices: string[] = [];
    const degraded = await snapshotManager.prepare(row, member, waiting.cutoff, "当前请求 C", new AbortController().signal, ["x".repeat(policy.inputTokens * 4)], (notice) => notices.push(notice));
    assert.equal(notices.length, 1, "历史给超长尾部让路时要说出来");
    assert.match(notices[0]!, /本轮没有带上主会话快照原文/);
    assert.ok(!degraded.includes("FIRST-A"), "让路之后不带历史原文");
    let summarized = false;
    const manager = new ChatContextManager(async (_member, _owner, prompt) => {
      assert.ok(prompt.indexOf("FIRST-A") < prompt.indexOf("REPLY-R"));
      assert.ok(prompt.indexOf("REPLY-R") < prompt.indexOf("LATER-B"));
      summarized = true;
      return { text: '{"summary":"顺序正确"}' };
    }, { ...policy, backgroundTokens: 10, recentTokens: 0, summaryTokens: 20 });
    await manager.prewarm(row.id, member);
    assert.ok(summarized);
    assert.equal((await chatContextStatus(row.id)).status, "idle");
  });

  await check("F3: 同一时间戳及多条慢回复的完成顺序不改变原消息顺序", async () => {
    const row = await room("ordered-ties");
    const messages = [
      { id: "ties-a", status: "done" }, { id: "ties-b", status: "queued" },
      { id: "ties-c", status: "running" }, { id: "ties-d", status: "done" },
    ];
    for (const message of messages) await db.insert(chatMessages).values({ ...message, roomId: row.id, role: "agent", author: "成员", body: message.id, createdAt: timestamp });
    const first = await captureChatSnapshot(row.id);
    assert.deepEqual(first.tail.map((message) => JSON.parse(message).body), ["ties-d"]);
    await db.update(chatMessages).set({ status: "failed" }).where(eq(chatMessages.id, "ties-c"));
    const second = await captureChatSnapshot(row.id);
    assert.equal(second.cutoff, first.cutoff);
    assert.deepEqual(second.tail.map((message) => JSON.parse(message).body), ["成员本轮未能回复。", "ties-d"]);
    await db.update(chatMessages).set({ status: "stopped" }).where(eq(chatMessages.id, "ties-b"));
    const final = await readChatHistory(row.id, await captureChatHistory(row.id));
    assert.deepEqual(final.messages.map((message) => message.messageId), ["ties-a", "ties-b", "ties-c", "ties-d"]);
    assert.deepEqual(final.messages.map((message) => JSON.parse(message.content).body), ["ties-a", "成员本轮回复已停止。", "成员本轮未能回复。", "ties-d"]);
  });

  await check("系统状态在冻结历史、临时尾部和摘要中使用中性系统归属，原界面文案不变", async () => {
    const row = await room("status-context");
    const messages = [
      { id: "status-a", role: "user", status: "done", author: "用户", body: "请回答" },
      { id: "status-b", role: "agent", status: "failed", author: "codex", body: "模型上游 503" },
      { id: "status-c", role: "agent", status: "stopped", author: "claude", body: stoppedBody },
      { id: "status-d", role: "agent", status: "running", author: "grok", body: "" },
      { id: "status-e", role: "agent", status: "failed", author: "codex", body: "接口错误 TAIL" },
      { id: "status-f", role: "agent", status: "done", author: "claude", body: "MODEL-DONE" },
    ];
    for (const [index, message] of messages.entries()) await db.insert(chatMessages).values({ ...message, roomId: row.id, createdAt: new Date(Date.parse(timestamp) + index).toISOString() });
    const snapshot = await captureChatSnapshot(row.id);
    const manager = new ChatContextManager(async () => { throw new Error("短历史不整理"); }, policy);
    const prompt = await manager.prepare(row, member, snapshot.cutoff, "继续", new AbortController().signal, snapshot.tail);
    for (const body of ["模型上游 503", stoppedBody, "接口错误 TAIL"]) assert.ok(!prompt.includes(body));
    const frozen = (await readChatHistory(row.id, snapshot.cutoff)).messages.map((entry) => JSON.parse(entry.content));
    assert.deepEqual(frozen.slice(1), [
      { role: "system", author: "系统", body: "codex本轮未能回复。" },
      { role: "system", author: "系统", body: "claude本轮回复已停止。" },
    ]);
    assert.deepEqual(snapshot.tail.map((content) => JSON.parse(content).role), ["system", "agent"]);
    assert.ok(prompt.includes("MODEL-DONE"));
    await db.update(chatMessages).set({ status: "failed", body: "较早回复失败" }).where(eq(chatMessages.id, "status-d"));
    const final = await captureChatSnapshot(row.id);
    assert.deepEqual(final.tail, []);
    assert.deepEqual((await readChatHistory(row.id, final.cutoff)).messages.map((entry) => entry.messageId), messages.map((message) => message.id));
    assert.equal(await captureChatHistory(row.id), final.cutoff);
    assert.equal(await manager.prepare(row, member, snapshot.cutoff, "继续", new AbortController().signal, snapshot.tail), prompt);
    const summaryManager = new ChatContextManager(async (_member, _owner, summary) => {
      for (const body of ["模型上游 503", stoppedBody, "接口错误 TAIL", "较早回复失败"]) assert.ok(!summary.includes(body));
      assert.ok(summary.includes('"role":"system"'));
      assert.ok(summary.includes("MODEL-DONE"));
      return { text: '{"summary":"保留对话"}' };
    }, { ...policy, backgroundTokens: 10, recentTokens: 0, summaryTokens: 20 });
    await summaryManager.prewarm(row.id, member);
    assert.ok((await chatContextStatus(row.id)).hasSummary);
    assert.equal((await roomMessages(row.id)).find((message) => message.id === "status-c")!.body, stoppedBody);
  });

  await check("旧错误归属条目启动时幂等修复，仅重建受影响摘要", async () => {
    const row = await room("legacy-status");
    const message = { id: "legacy-error", roomId: row.id, role: "agent" as const, author: "codex", status: "failed", body: "模型上游 503", createdAt: timestamp };
    await db.insert(chatMessages).values({ id: "legacy-user", roomId: row.id, role: "user", author: "用户", body: "已确认的决定", createdAt: "2026-08-31T00:00:00.000Z" });
    await db.insert(chatMessages).values(message);
    const cutoff = await captureChatHistory(row.id);
    const prefix = (await readChatHistory(row.id, cutoff)).messages[0]!;
    await db.insert(chatSummaries).values({ roomId: row.id, throughSequence: prefix.sequence, body: "未受影响的正确摘要", tokens: 20, createdAt: timestamp });
    const original = contextMessage({ ...message, status: undefined });
    await db.update(chatContextEntries).set({ content: original, tokens: estimateChatTokens(`${original}\n`) }).where(eq(chatContextEntries.messageId, message.id));
    await db.insert(chatSummaries).values({ roomId: row.id, throughSequence: cutoff, body: "错误归属的旧摘要", tokens: 20, createdAt: timestamp });
    const manager = new ChatContextManager(async () => { throw new Error("恢复不调用模型"); }, policy);
    await manager.recover();
    const entry = (await db.select().from(chatContextEntries).where(eq(chatContextEntries.messageId, message.id)))[0]!;
    assert.equal(entry.sequence, cutoff);
    assert.equal(JSON.parse(entry.content).role, "system");
    const history = await readChatHistory(row.id, cutoff);
    assert.equal(history.summary?.body, "未受影响的正确摘要");
    assert.ok(!JSON.stringify(history).includes("模型上游 503"));
    await manager.recover();
    assert.deepEqual(await readChatHistory(row.id, cutoff), history);
    assert.equal((await roomMessages(row.id)).find((entry) => entry.id === message.id)!.body, message.body);
  });

  await check("模型回复与界面正文分开存：回传失败的说明只进界面正文，上下文里是模型原话", async () => {
    const row = await room("model-reply");
    const modelReply = "已比较方案，建议选 B。";
    await db.insert(chatMessages).values({ id: "mr-user", roomId: row.id, role: "user", author: "用户", body: "把结论告诉主任务", createdAt: timestamp });
    await db.insert(chatMessages).values({ id: "mr-agent", roomId: row.id, role: "agent", author: "codex", status: "done", body: modelReply,
      modelReply: `${modelReply}\n[未发送到主任务：主任务已归档或不支持回传。]`, forwardError: "主任务已归档或不支持回传。", createdAt: new Date(Date.parse(timestamp) + 1).toISOString() });
    const history = await readChatHistory(row.id, await captureChatHistory(row.id));
    assert.deepEqual(JSON.parse(history.messages.at(-1)!.content), { role: "agent", author: "codex", body: `${modelReply}\n[未发送到主任务：主任务已归档或不支持回传。]` });
    const shown = (await roomMessages(row.id)).find((message) => message.id === "mr-agent")!;
    assert.equal(shown.body, modelReply);
    assert.equal("modelReply" in shown, false, "模型原话不出现在界面快照里");
  });
  assert.deepEqual(failures, []);
} finally {
  for (const id of rooms) await service.stop(id);
  await eventually(async () => inflight === 0, "清理测试调用");
  await delay(30);
  dbClient.close();
  rmSync(stage, { recursive: true, force: true });
}
