// 侧聊的历史整理引擎（ChatContextManager）：短对话不压缩、接近阈值后台预压缩、超预算前台分批整理、失败冷却、
// 重启后复用摘要、旧请求按自己的快照取摘要版本；以及群聊/助手退役那一次升级只删它们的房间、不碰侧聊。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import type { ChatMember, ChatSnapshot } from "@navi/shared/chat";

const stage = mkdtempSync(join(tmpdir(), "navi-side-chat-context-"));
process.env.NAVI_DB = join(stage, "test.db");
process.env.NAVI_RUNS_DIR = join(stage, "runs");
const { db, dbClient, ensureSchema } = await import("../src/db/index.js");
const { projects, tasks, chatRooms, chatMessages, chatSummaries, chatContextEntries, chatContextStates } = await import("../src/db/schema.js");
const { ChatService } = await import("../src/chat/service.js");
const { ChatContextManager } = await import("../src/chat/context.js");
const { captureChatHistory, readChatHistory, chatContextStatus, contextState, setContextState } = await import("../src/chat/context-store.js");
const { estimateChatTokens, parseChatSummary, contextMessage } = await import("../src/chat/context-format.js");
const { parseSideChatReply } = await import("../src/chat/side-prompt.js");
const { limitedChatInvoke } = await import("../src/chat/invocation-queue.js");
const { mountChatRoutes } = await import("../src/chat/routes.js");
const { SINGLE_ACTOR, setActor } = await import("../src/auth/context.js");
const { setInstanceMode } = await import("../src/auth/mode.js");
const timestamp = "2026-09-01T00:00:00.000Z";
// 群聊/助手退役前的老库：群聊、助手的房间没有主任务，侧聊挂着主任务；还留着点名、派任务列和清空点表。
await dbClient.executeMultiple(`
  CREATE TABLE chat_rooms (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, owner_user_id TEXT, name TEXT NOT NULL, members TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'chat', parent_task_id TEXT, created_at TEXT NOT NULL
  );
  INSERT INTO chat_rooms VALUES ('legacy-group', 'project', NULL, '旧群', '[]', 'chat', NULL, '${timestamp}'),
    ('legacy-assistant', 'project', NULL, 'Navi 助手', '[]', 'assistant', NULL, '${timestamp}'),
    ('legacy-side', 'project', NULL, '侧聊', '[]', 'side', 'legacy-task', '${timestamp}');
  CREATE TABLE chat_context_states (room_id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'idle', error TEXT, updated_at TEXT NOT NULL);
  INSERT INTO chat_context_states VALUES ('legacy-side', 'failed', '旧失败', '${timestamp}'), ('legacy-group', 'idle', NULL, '${timestamp}');
  CREATE TABLE chat_messages (
    id TEXT PRIMARY KEY, room_id TEXT NOT NULL, role TEXT NOT NULL, member_id TEXT, author TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '', mentions TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'done',
    task_id TEXT, context TEXT, created_at TEXT NOT NULL
  );
  INSERT INTO chat_messages (id, room_id, role, author, body, status, created_at)
    VALUES ('legacy-reply', 'legacy-side', 'agent', 'codex', '旧模型回复', 'done', '${timestamp}'),
      ('legacy-system-error', 'legacy-side', 'agent', 'codex', '旧系统错误', 'failed', '2026-09-01T00:00:00.001Z'),
      ('legacy-group-message', 'legacy-group', 'user', '用户', '@codex 群聊旧消息', 'done', '${timestamp}'),
      ('legacy-assistant-message', 'legacy-assistant', 'user', '用户', '助手旧消息', 'done', '${timestamp}');
  CREATE TABLE chat_context_resets (room_id TEXT PRIMARY KEY, after_sequence INTEGER NOT NULL, cleared_at TEXT NOT NULL);
  INSERT INTO chat_context_resets VALUES ('legacy-side', 0, '${timestamp}');
`);
await ensureSchema();
await ensureSchema();
await setInstanceMode("single", stage);
assert.equal((await contextState("legacy-side"))?.failedAt, timestamp);
assert.equal((await db.select().from(chatMessages).where(eq(chatMessages.id, "legacy-reply")))[0]!.modelReply, "旧模型回复");
assert.equal((await db.select().from(chatMessages).where(eq(chatMessages.id, "legacy-system-error")))[0]!.modelReply, null);
assert.deepEqual((await db.select().from(chatRooms)).map((room) => room.id), ["legacy-side"], "群聊和助手的房间随升级删掉，侧聊留着");
assert.deepEqual((await db.select().from(chatMessages)).map((message) => message.id).sort(), ["legacy-reply", "legacy-system-error"], "群聊和助手的消息一并删掉");
assert.equal((await contextState("legacy-group")), undefined);
const columns = async (table: string) => (await dbClient.execute(`PRAGMA table_info(${table})`)).rows.map((row) => String(row.name));
assert.ok(!(await columns("chat_rooms")).includes("kind"));
for (const column of ["mentions", "task_id", "assistant"]) assert.ok(!(await columns("chat_messages")).includes(column), column);
assert.equal((await dbClient.execute("SELECT name FROM sqlite_master WHERE name = 'chat_context_resets'")).rows.length, 0);
await db.delete(chatRooms).where(eq(chatRooms.id, "legacy-side"));
console.log("✓ 群聊/助手退役：只删没有主任务的房间及其内容，侧聊与它的修复（模型回复回填、失败时间）照旧幂等");

await db.insert(projects).values({ id: "project", name: "上下文测试", repoPath: stage, createdAt: timestamp });
await db.insert(tasks).values({ id: "parent", projectId: "project", title: "主任务", body: "", mode: "single", createdAt: timestamp, updatedAt: timestamp });
const member: ChatMember = { id: "codex", name: "codex", agentType: "codex", executorId: null, model: "fixture-model", reasoningEffort: null };
const policy = { inputTokens: 12000, backgroundTokens: 6000, recentTokens: 1500, summaryTokens: 500, batchTokens: 6000 };
let serial = 0;
const createRoom = async (id: string) => (await db.insert(chatRooms).values({ id, name: "侧聊", projectId: "project", parentTaskId: "parent", members: JSON.stringify([member]), createdAt: timestamp }).returning())[0]!;
async function seed(roomId: string, count: number, size = 800) {
  for (let i = 0; i < count; i++) await db.insert(chatMessages).values({ id: `seed-${++serial}`, roomId, role: "user", author: "用户", body: `KEEP-${i}:${"x".repeat(size)}`, createdAt: new Date(Date.parse(timestamp) + serial * 100).toISOString() });
}
async function eventually(check: () => Promise<boolean>, description: string) {
  for (let i = 0; i < 300; i++) { if (await check()) return; await delay(10); }
  throw new Error(`等待超时：${description}`);
}

const calls: { summary: boolean; prompt: string }[] = [];
let mode: "ok" | "invalid" | "hold-summary" = "ok";
let inflight = 0;
let maximum = 0;
const invoke: ConstructorParameters<typeof ChatService>[0] = async (member, _owner, prompt, signal, _project, options) => {
  const summary = options.purpose === "summary";
  calls.push({ summary, prompt });
  inflight++;
  maximum = Math.max(maximum, inflight);
  try {
    if (summary && mode === "hold-summary") {
      await new Promise<void>((_resolve, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    signal.throwIfAborted();
    await delay(5);
    if (summary) return { text: mode === "invalid" ? '{"task":{"title":"不得执行"}}' : '{"summary":"用户早期决定 KEEP-0；兼容性仍待验证。"}' };
    return { text: JSON.stringify({ reply: `回复-${member.name}-已完成`, forward: null }) };
  } finally { inflight--; }
};
const service = new ChatService(invoke, policy);
const app = new Hono();
app.use("*", async (c, next) => { setActor(c, SINGLE_ACTOR); await next(); });
mountChatRoutes(app, service);
const snapshot = async (roomId: string) => (await app.request(`/chats/${roomId}`)).json() as Promise<ChatSnapshot>;
const settled = async (roomId: string) => eventually(async () => !(await snapshot(roomId)).messages.some((message) => message.status === "queued" || message.status === "running"), `回复结束 ${roomId}`);
const send = async (roomId: string, body: string, messageId = `message-${++serial}`) => {
  const response = await app.request(`/chats/${roomId}/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: messageId, body }) });
  assert.equal(response.status, 202, await response.text());
  await settled(roomId);
};
const summaries = () => calls.filter((call) => call.summary);
const replies = () => calls.filter((call) => !call.summary);
const historyOf = (prompt: string) => prompt.split("【当前用户消息】")[0]!;

try {
  assert.ok(estimateChatTokens("汉".repeat(100)) > estimateChatTokens("x".repeat(100)));
  for (const text of ["oops", "null", "[]", '{"summary":12}', '{"summary":{}}', '{"summary":""}', JSON.stringify({ summary: "汉".repeat(1000) })]) assert.throws(() => parseChatSummary(text, 500));
  // 下面两条过去都会整轮作废（摘要还要赔上五分钟失败冷却），共同点是「内容本身有效、只是
  // 包装不标准」：一个多了句尾随废话，一个被数组包了一层。现在按内容判断，不按包装判断；
  // 真正无效的（上面那一排）仍然抛。
  assert.equal(parseChatSummary('{"summary":"ok"} 结语', 500), "ok");
  assert.equal(parseChatSummary('[{"summary":"ok"}]', 500), "ok");
  // 尾随说明里带对象示例时按形状挑候选，不能取到那个示例。
  assert.equal(parseChatSummary('{"summary":"ok"} 备注：形如 {"foo":"bar"}', 500), "ok");
  for (const [prefix, suffix] of [["", ""], ["整理好了。\n", ""], ["```json\n", "\n```"], ["整理好了。\n```json\n", "\n```"], ['{"旧输出":"忽略"}\n', ""]]) {
    assert.equal(parseChatSummary(`${prefix}${JSON.stringify({ summary: ' 保留决定 {A} 与 "B" ', metadata: { extra: true }, task: { title: "忽略" } })}${suffix}`, 500), '保留决定 {A} 与 "B"');
    const reply = parseSideChatReply(`${prefix}{"reply":"已处理","forward":null,"extra":true}${suffix}`, "解释一下");
    assert.deepEqual(reply, { reply: "已处理", forward: null }, `${prefix}…${suffix}`);
  }
  console.log("✓ 摘要与侧聊回复共用最终 JSON 容错，前缀、围栏、额外字段可接受；类型、空值、预算仍校验");
  assert.equal(JSON.parse(contextMessage({ role: "user", author: "用户", body: '完整🙂\n"消息"' })).body, '完整🙂\n"消息"');

  const legacy = await createRoom("legacy");
  await seed(legacy.id, 530, 10);
  const legacyCutoff = await captureChatHistory(legacy.id);
  const legacyHistory = await readChatHistory(legacy.id, legacyCutoff);
  assert.equal(legacyHistory.messages.length, 530);
  assert.ok(legacyHistory.messages[0]!.content.includes("KEEP-0"));
  assert.equal((await snapshot(legacy.id)).messages.length, 500);
  assert.equal(await captureChatHistory(legacy.id), legacyCutoff);
  console.log("✓ 冻结幂等，超过页面 500 条的历史仍完整参与上下文");

  const short = await createRoom("short");
  await seed(short.id, 1, 10);
  await send(short.id, "先说背景");
  await delay(30);
  assert.equal(summaries().length, 0);
  const first = replies().at(-1)!.prompt;
  await send(short.id, "继续");
  const second = replies().at(-1)!.prompt;
  assert.ok(second.startsWith(historyOf(first)), "普通追加保持已有历史前缀");
  assert.ok(historyOf(second).includes("先说背景") && historyOf(second).includes("回复-codex-已完成"));
  assert.equal(summaries().length, 0);
  console.log("✓ 短对话不压缩；普通追加保持已有历史前缀，上一轮问答进入历史");

  const background = await createRoom("background");
  await seed(background.id, 23);
  mode = "hold-summary";
  const before = calls.length;
  await send(background.id, "给建议");
  await eventually(async () => (await snapshot(background.id)).context?.status === "compacting", "后台压缩启动");
  const batchCalls = calls.slice(before);
  assert.deepEqual(batchCalls.map((call) => call.summary), [false, true], "回复先完成，之后只启动一份后台摘要");
  assert.equal((await snapshot(background.id)).messages.at(-1)!.status, "done");
  const stop = await app.request(`/chats/${background.id}/stop`, { method: "POST" });
  assert.equal(stop.status, 200);
  await eventually(async () => inflight === 0, "停止摘要进程");
  assert.equal((await snapshot(background.id)).context?.status, "stopped");
  assert.equal((await db.select().from(chatSummaries).where(eq(chatSummaries.roomId, background.id))).length, 0);
  console.log("✓ 回复完成后只启动一份后台摘要；停止状态刷新可见，取消不采用半成品");

  mode = "ok";
  await send(background.id, "停止后继续");
  await eventually(async () => !!(await snapshot(background.id)).context?.hasSummary && (await snapshot(background.id)).context?.status === "idle", "下一轮后预压缩完成");
  const sharedSummaryCount = summaries().length;
  const version = (await db.select().from(chatSummaries).where(eq(chatSummaries.roomId, background.id))).at(-1)!;
  await send(background.id, "继续讨论");
  await delay(30);
  assert.equal(summaries().length, sharedSummaryCount, "后续小轮次不重复压缩");
  const prepared = replies().at(-1)!.prompt;
  assert.ok(prepared.includes(version.body));
  assert.ok(estimateChatTokens(prepared) <= policy.inputTokens);
  const allOriginals = await db.select().from(chatMessages).where(eq(chatMessages.roomId, background.id));
  assert.equal(allOriginals.filter((message) => message.body.startsWith("KEEP-")).length, 23);
  console.log("✓ 接近阈值才预压缩；摘要后续复用，后续小轮次不重复压缩，原文不删除");

  const restart = new ChatContextManager(invoke, policy);
  await setContextState(background.id, "compacting");
  await restart.recover();
  assert.equal((await chatContextStatus(background.id)).status, "stopped");
  const cutoff = await restart.capture(background.id);
  const restartedPrompt = await restart.prepare(background, member, cutoff, "重启后", new AbortController().signal);
  assert.ok(restartedPrompt.includes(version.body));
  assert.equal(summaries().length, sharedSummaryCount);
  await seed(background.id, 30);
  await restart.prewarm(background.id, member);
  const oldPrompt = await restart.prepare(background, member, cutoff, "旧快照", new AbortController().signal);
  assert.ok(oldPrompt.includes(version.body));
  assert.ok(!oldPrompt.includes("KEEP-29"));
  console.log("✓ 摘要重启后复用；旧请求选用对应摘要版本，不混入之后的新消息");

  const foreground = await createRoom("foreground");
  await seed(foreground.id, 65, 1000);
  const callsBeforeForeground = summaries().length;
  await send(foreground.id, "积压较长，请回答");
  await delay(30);
  const foregroundSummaries = summaries().slice(callsBeforeForeground);
  assert.ok(foregroundSummaries.length > 1);
  assert.equal(new Set(foregroundSummaries.map((call) => call.prompt)).size, foregroundSummaries.length);
  assert.ok(estimateChatTokens(replies().at(-1)!.prompt) <= policy.inputTokens);
  assert.equal((await snapshot(foreground.id)).messages.at(-1)!.status, "done");
  console.log("✓ 前台超预算兜底按完整消息分批整理，输入保持在估算预算内");

  const failure = await createRoom("failure");
  await seed(failure.id, 23);
  mode = "invalid";
  await send(failure.id, "建议");
  await eventually(async () => (await snapshot(failure.id)).context?.status === "failed", "持久摘要失败");
  assert.equal((await snapshot(failure.id)).messages.at(-1)!.status, "done");
  const failedCount = summaries().length;
  await send(failure.id, "继续");
  await delay(30);
  assert.equal(summaries().length, failedCount);
  assert.deepEqual((await snapshot(failure.id)).context, { status: "idle", error: null, hasSummary: false });
  const savedFailure = (await contextState(failure.id))?.failedAt;
  const savedCause = (await contextState(failure.id))?.error;
  assert.ok(savedFailure);
  assert.equal(savedCause, "摘要格式无效，原始消息已保留。");
  const afterFailureRestart = new ChatContextManager(invoke, policy);
  await afterFailureRestart.recover();
  await afterFailureRestart.prewarm(failure.id, member);
  assert.equal(summaries().length, failedCount, "提示归位后及重启后仍保留后台五分钟冷却");
  assert.equal((await contextState(failure.id))?.failedAt, savedFailure);
  assert.equal((await db.select().from(chatSummaries).where(eq(chatSummaries.roomId, failure.id))).length, 0);
  await seed(failure.id, 30);
  await send(failure.id, "超额重试");
  assert.equal(summaries().length, failedCount);
  const overBudget = (await snapshot(failure.id)).messages.at(-1)!;
  assert.equal(overBudget.status, "failed");
  assert.ok(overBudget.body.includes(savedCause!));
  assert.equal((await chatContextStatus(failure.id)).error, savedCause);
  assert.equal((await chatContextStatus(failure.id)).status, "failed");
  assert.equal((await contextState(failure.id))?.failedAt, savedFailure, "再次显示失败提示不延长冷却");
  assert.ok((await db.select().from(chatContextEntries).where(eq(chatContextEntries.roomId, failure.id))).length > 50);
  console.log("✓ 后台失败保留原文且不覆盖正常回复；失败冷却防止每轮重复付费重试，超额不静默截断");

  const partial = await createRoom("partial-failure");
  await seed(partial.id, 20, 1100);
  let partialCalls = 0;
  const partialManager = new ChatContextManager(async () => {
    if (++partialCalls === 2) throw new Error("模型上游 503");
    return { text: '整理好了。```json\n{"summary":"保留用户决定 KEEP-0","metadata":{"extra":true}}\n```' };
  }, { ...policy, batchTokens: 3000 });
  await partialManager.prewarm(partial.id, member);
  assert.equal(partialCalls, 2);
  assert.deepEqual(await chatContextStatus(partial.id), { status: "failed", error: "模型上游 503", hasSummary: true });
  const partialCutoff = await captureChatHistory(partial.id);
  const partialHistory = await readChatHistory(partial.id, partialCutoff);
  assert.ok(partialHistory.tokens <= policy.backgroundTokens);
  await db.update(chatContextStates).set({ failedAt: new Date(Date.now() - 300001).toISOString() }).where(eq(chatContextStates.roomId, partial.id));
  await partialManager.prewarm(partial.id, member);
  assert.equal(partialCalls, 2, "多批整理中途失败后历史已够用，不再调用模型");
  assert.deepEqual(await chatContextStatus(partial.id), { status: "idle", error: null, hasSummary: true });
  assert.deepEqual(await readChatHistory(partial.id, partialCutoff), partialHistory);
  const partialPrompt = await partialManager.prepare(partial, member, partialCutoff, "继续", new AbortController().signal);
  assert.ok(partialPrompt.includes("保留用户决定 KEEP-0"));
  assert.ok(partialPrompt.includes("KEEP-19"));
  await setContextState(partial.id, "failed", "模型上游 503");
  const partialFailureAt = (await contextState(partial.id))?.failedAt;
  await partialManager.prepare(partial, member, partialCutoff, "正常继续", new AbortController().signal);
  assert.deepEqual(await chatContextStatus(partial.id), { status: "idle", error: null, hasSummary: true });
  await seed(partial.id, 40);
  const blockedAfterRestart = new ChatContextManager(async () => { throw new Error("冷却期不能重复调用模型"); }, policy);
  await blockedAfterRestart.recover();
  await assert.rejects(blockedAfterRestart.prepare(partial, member, await captureChatHistory(partial.id), "超额继续", new AbortController().signal), /请稍后重试。模型上游 503/);
  assert.deepEqual(await chatContextStatus(partial.id), { status: "failed", error: "模型上游 503", hasSummary: true });
  assert.equal((await contextState(partial.id))?.failedAt, partialFailureAt);
  console.log("✓ 分批整理中途失败后，冷却结束且历史已够用时归位提示，保留已完成摘要与近期原文");

  const tolerant = await createRoom("tolerant-foreground");
  await seed(tolerant.id, 65, 1000);
  await setContextState(tolerant.id, "failed", "旧格式错误");
  await db.update(chatContextStates).set({ failedAt: new Date(Date.now() - 60001).toISOString() }).where(eq(chatContextStates.roomId, tolerant.id));
  const tolerantManager = new ChatContextManager(async () => ({ text: '整理结果：\n{"summary":"KEEP-0 与 TASK-1 已确认","extra":"忽略"}' }), policy);
  const tolerantPrompt = await tolerantManager.prepare(tolerant, member, await captureChatHistory(tolerant.id), "继续", new AbortController().signal);
  assert.ok(tolerantPrompt.includes("KEEP-0 与 TASK-1 已确认"));
  assert.ok(estimateChatTokens(tolerantPrompt) <= policy.inputTokens);
  assert.equal((await chatContextStatus(tolerant.id)).status, "idle");
  assert.equal((await contextState(tolerant.id))?.failedAt, null, "前台冷却期满后整理成功，清除旧失败时间");
  console.log("✓ 长历史前台整理接受带说明及额外字段的合法摘要，不再因输出包装阻塞回复");

  let running = 0;
  let peak = 0;
  const limited = limitedChatInvoke(async (_member, _owner, _prompt, signal) => {
    signal.throwIfAborted(); running++; peak = Math.max(peak, running); await delay(20); running--; return { text: "ok" };
  });
  const canceled = new AbortController();
  const queue = Array.from({ length: 8 }, (_, i) => limited(member, null, "fixture", i === 7 ? canceled.signal : new AbortController().signal, "project",
    i % 2 ? { purpose: "summary" } : { purpose: "side", taskId: "parent" }));
  canceled.abort();
  const results = await Promise.allSettled(queue);
  assert.equal(results.filter((result) => result.status === "rejected").length, 1);
  assert.equal(peak, 4);
  assert.ok(maximum <= 4);
  console.log("✓ 侧聊回复和摘要共用四路调用额度；排队取消不泄漏并发槽位");
  console.log("side chat context regression passed");
} finally {
  for (const room of await db.select().from(chatRooms)) await service.stop(room.id);
  await eventually(async () => inflight === 0, "测试调用清理");
  await delay(50);
  dbClient.close();
  rmSync(stage, { recursive: true, force: true });
}
