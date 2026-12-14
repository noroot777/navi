// Bot 的定时与查工作回顾（docs/bots.md §5、§6「用户的工作回顾」）。
//
// 钉的是这几件事，接口一律走真 Request 打进 `authGate → resourceGate → botWriteGate → personalWriteGate → 路由`：
//   ① cron 写法校验、下一次运行、一天几次；任务卡片的写法能切开；
//   ② Bot 建 / 列 / 改 / 暂停 / 删自己的定时：时间、指令、密度、上限都校验；别的身份 403；主人走 /bots/:id/schedules；
//      任务自己那一条「到点重跑」的接口看不见、改不着 Bot 的定时；
//   ③ 到点：往对话托盘落一条系统代写的定时消息（来源 bot-schedule:<id>、原定时刻、正文开头【定时】），跟消费这一班同一笔；
//      同一分钟不落第二条、一次性只落一次；Bot 暂停不触发也不消费，恢复后照送；投递时等 Bot 恢复、排在用户的话后面，
//      会话里记下是哪条定时（前端画时钟）；停掉 / 改时间 / 删掉的定时，到点落下还没送的那条撤回；
//   ④ 账本：定时消息送进对话记一笔「定时：<指令>」；用户自己在对话上排的定时消息不算；
//   ⑤ 查工作回顾：整理完的日子给事和关键决策（跟 /retro/events、/retro/decisions 同一份），没整理完的日子退回那天的
//      任务列表并写明；只看 Bot 看得见的项目；关键词、点名项目、日子范围；
//   ⑥ 删 Bot 定时一起删。
// 对话一直停在「回合里」（带回合凭证、status running）：落下的消息只会排着，测试不起任何执行器。
//
// 跑法（自带临时库）：
//   npm -w server run test:bot-schedule
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { requireTmpDb, releaseTmpDb } from "./tmp-db.js";

const stage = mkdtempSync(join(tmpdir(), "navi-bot-schedule-"));
process.env.NAVI_DB ||= join(stage, "bots.db");
process.env.NAVI_BOTS_DIR = join(stage, "bots");
requireTmpDb("test-bot-schedule");

const { db, ensureSchema } = await import("../src/db/index.js");
const {
  botLedger, projects, retroDays, retroDecisions, retroEventDays, retroEventTasks, retroEvents, retroUnits,
  scheduledMessages, schedules, sessionTurns, sessions, tasks,
} = await import("../src/db/schema.js");
const { and, eq } = await import("drizzle-orm");
const mode = await import("../src/auth/mode.js");
const { Hono } = await import("hono");
const { authGate } = await import("../src/auth/middleware.js");
const { resourceGate } = await import("../src/auth/resource-gate.js");
const { personalWriteGate } = await import("../src/auth/personal-gate.js");
const { botActionEffects, botWriteGate } = await import("../src/bot/gate.js");
const { requestReceipts } = await import("../src/request-receipts.js");
const { fireBotSchedule } = await import("../src/bot/schedules.js");
const { deliveryOptions, botAutoWake } = await import("../src/pending-verdict.js");
const { deliveryVerdictOf } = await import("../src/pending-delivery-facts.js");
const { pendingMessageOrder } = await import("../src/pending-monitor-batch.js");
const { markSent, pendingMessageRow } = await import("../src/pending-messages.js");
const { recordUserConversationTurn } = await import("../src/conversation-turn.js");
const { parseSessionOutput } = await import("@navi/shared/session-output");
const { cronError, cronRunsPerDay, nextCronRun } = await import("@navi/shared/cron");
const { botScheduleIdOf, botScheduleOrigin, BOT_SCHEDULE_MAX } = await import("@navi/shared/bot-schedule");
const { botTaskRef, splitBotTaskRefs } = await import("@navi/shared/bot");
const { localDay } = await import("@navi/shared/retro");
const { api } = await import("../src/routes.js");

await ensureSchema();
await mode.setInstanceMode("single", stage);

// ── ① 纯函数 ──────────────────────────────────────────────────────────────
{
  assert.equal(cronError("0 9 * * 1-5"), null);
  assert.equal(cronError("*/15 8-18 1,15 * *"), null);
  assert.match(cronError("0 9 * *") ?? "", /五段/);
  assert.match(cronError("60 9 * * *") ?? "", /0–59/);
  assert.match(cronError("0 9 * * mon") ?? "", /不认得/);
  assert.match(cronError("0 18-9 * * *") ?? "", /前大后小/);
  assert.equal(cronRunsPerDay("0 9 * * *"), 1);
  assert.equal(cronRunsPerDay("*/15 * * * *"), 96);
  const from = new Date(2026, 11, 14, 9, 0, 30); // 周一 09:00:30
  assert.deepEqual(nextCronRun("0 9 * * 1-5", from), new Date(2026, 11, 15, 9, 0), "当分钟不算，下一次是明天");
  assert.deepEqual(nextCronRun("30 9 * * *", from), new Date(2026, 11, 14, 9, 30));
  assert.deepEqual(nextCronRun("0 10 * * 6", from), new Date(2026, 11, 19, 10, 0), "周六");
  assert.equal(nextCronRun("0 9 30 2 *", from), null, "2 月没有 30 日");
  assert.equal(botScheduleIdOf(botScheduleOrigin("s1")), "s1");
  assert.equal(botScheduleIdOf("monitor:x"), null);
  assert.deepEqual(splitBotTaskRefs(`看 ${botTaskRef("Ab_c-1")} 和 ${botTaskRef("t2")}。`), [
    { kind: "text", text: "看 " }, { kind: "task", taskId: "Ab_c-1" }, { kind: "text", text: " 和 " }, { kind: "task", taskId: "t2" },
    { kind: "text", text: "。" },
  ]);
  assert.deepEqual(splitBotTaskRefs("[[task:]] 不算"), [{ kind: "text", text: "[[task:]] 不算" }]);
}

const at = new Date().toISOString();
const today = localDay(at);
for (const dir of ["repo-a", "repo-b"]) mkdirSync(join(stage, dir), { recursive: true });
await db.insert(projects).values([
  { id: "p-a", name: "alpha", repoPath: join(stage, "repo-a"), apiKeys: null, workflowId: null, createdAt: at },
  { id: "p-b", name: "beta", repoPath: join(stage, "repo-b"), apiKeys: null, workflowId: null, createdAt: at },
] as never);

const app = new Hono();
app.use("*", authGate());
app.use("/api/*", resourceGate());
app.use("/api/*", botWriteGate());
app.use("/api/*", personalWriteGate());
app.use("/api/*", requestReceipts());
app.use("/api/*", botActionEffects());
app.route("/api", api);

type Reply = { status: number; body: Record<string, unknown>; list: Record<string, unknown>[]; text: string };
const call = async (path: string, method: string, headers: Record<string, string> = {}, body?: unknown): Promise<Reply> => {
  const res = await app.fetch(new Request(`http://127.0.0.1:4317${path}`, {
    method, headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  const text = await res.text();
  let parsed: unknown = {};
  try { parsed = JSON.parse(text); } catch { /* 不是 JSON 就看 text */ }
  return {
    status: res.status, text,
    body: Array.isArray(parsed) ? {} : (parsed as Record<string, unknown>),
    list: Array.isArray(parsed) ? (parsed as Record<string, unknown>[]) : [],
  };
};

const created = await call("/api/bots", "POST", {}, { name: "小助手", executor: { agentType: "claude" }, visibleProjectIds: ["p-a"] });
assert.equal(created.status, 201, created.text);
const bot = created.body as { id: string; taskId: string };
const TOKEN = "turn-1";
await db.update(tasks).set({ status: "running", activeTurnToken: TOKEN }).where(eq(tasks.id, bot.taskId));
const AS_BOT = { "x-navi-source-task-id": bot.taskId, "x-navi-turn-token": TOKEN };
const later = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const scheduleRow = async (id: string) => (await db.select().from(schedules).where(eq(schedules.id, id)))[0]!;
const firedOf = async (id: string) => db.select().from(scheduledMessages).where(eq(scheduledMessages.origin, botScheduleOrigin(id)));

// ── ② 建、列、改、删 ───────────────────────────────────────────────────────
let onceId = "";
let cronId = "";
{
  const create = (body: unknown, headers = AS_BOT) => call("/api/bot-turn/schedules", "POST", headers, body);
  assert.equal((await create({ kind: "once", at: later(60), message: "x" }, {})).status, 403, "只有 Bot 的回合凭证能建");
  assert.equal((await create({ kind: "once", at: later(-1), message: "x" })).status, 400, "一次性的时间要在将来");
  assert.equal((await create({ kind: "once", at: "明天", message: "x" })).status, 400);
  assert.equal((await create({ kind: "cron", cron: "0 25 * * *", message: "x" })).status, 400);
  assert.match((await create({ kind: "cron", cron: "*/5 * * * *", message: "x" })).text, /15 分钟/, "太密的拒收");
  assert.equal((await create({ kind: "cron", cron: "0 9 * * *", message: "  " })).status, 400, "指令必填");
  assert.equal((await create({ kind: "cron", cron: "0 9 * * *", message: "x".repeat(501) })).status, 400);
  assert.equal((await create({ kind: "weekly", message: "x" })).status, 400);

  const once = await create({ kind: "once", at: later(60), message: "提醒用户看 CI" });
  assert.equal(once.status, 201, once.text);
  onceId = String(once.body.id);
  assert.equal(once.body.enabled, true);
  assert.equal(once.body.nextRunAt, (await scheduleRow(onceId)).at);
  const cron = await create({ kind: "cron", cron: " 0  9 * * 1-5 ", message: "总结昨天派出去的任务" });
  assert.equal(cron.status, 201, cron.text);
  cronId = String(cron.body.id);
  assert.equal(cron.body.cron, "0 9 * * 1-5", "空白归一");
  assert.ok(cron.body.nextRunAt, "周期的给下一次");
  const row = await scheduleRow(cronId);
  assert.equal(row.taskId, bot.taskId);
  assert.equal(row.message, "总结昨天派出去的任务");

  const listed = await call("/api/bot-turn/schedules", "GET", AS_BOT);
  assert.deepEqual(listed.list.map((item) => item.id), [onceId, cronId]);
  assert.deepEqual((await call(`/api/bots/${bot.id}/schedules`, "GET")).list.map((item) => item.id), [onceId, cronId], "主人看得到同一份");
  assert.equal((await call("/api/bot-turn/schedules", "GET")).status, 403);

  // 任务自己那一条「到点重跑」看不见、删不掉 Bot 的定时。
  assert.equal((await call(`/api/tasks/${bot.taskId}/schedule`, "GET")).text, "null");
  await db.update(tasks).set({ status: "done", activeTurnToken: null }).where(eq(tasks.id, bot.taskId));
  await call(`/api/tasks/${bot.taskId}/schedule`, "DELETE");
  await db.update(tasks).set({ status: "running", activeTurnToken: TOKEN }).where(eq(tasks.id, bot.taskId));
  assert.equal((await call("/api/bot-turn/schedules", "GET", AS_BOT)).list.length, 2, "任务那套删除不碰 Bot 的定时");

  // 改：指令、暂停 / 恢复、改时间。
  const patch = (id: string, body: unknown, headers: Record<string, string> = AS_BOT) =>
    call(`/api/bot-turn/schedules/${id}`, "PATCH", headers, body);
  assert.equal((await patch(cronId, { message: "总结昨天的任务" })).body.message, "总结昨天的任务");
  const paused = await patch(cronId, { enabled: false });
  assert.equal(paused.body.enabled, false);
  assert.equal(paused.body.nextRunAt, null, "暂停了没有下一次");
  assert.equal((await patch(cronId, { enabled: "no" })).status, 400);
  assert.equal((await patch(cronId, { cron: "0 8 * * *" })).body.enabled, true, "改时间就重新排上");
  assert.equal((await patch(cronId, { cron: "bad" })).status, 400);
  assert.equal((await patch("nope", { enabled: false })).status, 404);
  // 主人也能改、能删；别人的（或不存在的 Bot）404。
  const owner = await call(`/api/bots/${bot.id}/schedules/${cronId}`, "PATCH", {}, { enabled: false });
  assert.equal(owner.status, 200, owner.text);
  assert.equal(owner.body.enabled, false);
  assert.equal((await call(`/api/bots/nope/schedules/${cronId}`, "PATCH", {}, { enabled: true })).status, 404);
  await call(`/api/bots/${bot.id}/schedules/${cronId}`, "PATCH", {}, { enabled: true });

  // 上限。
  const extra: string[] = [];
  for (let i = 2; i < BOT_SCHEDULE_MAX; i++) extra.push(String((await create({ kind: "cron", cron: `${i} 3 * * *`, message: `第 ${i} 条` })).body.id));
  assert.equal((await create({ kind: "cron", cron: "0 4 * * *", message: "多一条" })).status, 409, `最多 ${BOT_SCHEDULE_MAX} 条`);
  for (const id of extra) assert.equal((await call(`/api/bot-turn/schedules/${id}`, "DELETE", AS_BOT)).status, 200);
  assert.equal((await call(`/api/bot-turn/schedules/${extra[0]}`, "DELETE", AS_BOT)).status, 404);
}

// ── ③ 到点 ────────────────────────────────────────────────────────────────
{
  // 一次性：时间改到刚过去（绕开「要在将来」那道校验，只为让它到点）。
  const planned = new Date(Date.now() - 30_000).toISOString();
  await db.update(schedules).set({ at: planned }).where(eq(schedules.id, onceId));
  const now = new Date();
  await fireBotSchedule(await scheduleRow(onceId), now);
  await fireBotSchedule(await scheduleRow(onceId), now);
  const fired = await firedOf(onceId);
  assert.equal(fired.length, 1, "一次性只落一条");
  const message = fired[0]!;
  assert.equal(message.taskId, bot.taskId);
  assert.equal(message.mode, "timed");
  assert.equal(message.status, "pending");
  assert.equal(message.sendAt, planned, "sendAt = 原定那一刻");
  assert.match(message.text, /^【定时】这条是 Navi 按你建的定时送来的/);
  assert.match(message.text, /要做的事：提醒用户看 CI/);
  const consumed = await scheduleRow(onceId);
  assert.equal(consumed.enabled, false, "一次性跑过就停");
  assert.equal(consumed.lastRunAt, now.toISOString());
  const view = (await call("/api/bot-turn/schedules", "GET", AS_BOT)).list.find((item) => item.id === onceId)!;
  assert.equal(view.nextRunAt, null);
  assert.equal((await call(`/api/bot-turn/schedules/${onceId}`, "PATCH", AS_BOT, { enabled: true })).status, 409, "跑过的一次性要改时间才能再开");

  // 投递：系统代写、记下是哪条定时；Bot 暂停时等着；排在用户的话后面。
  assert.equal(botAutoWake(message), true);
  const options = deliveryOptions(message);
  assert.equal(options.byBackend, true);
  assert.deepEqual(options.botSchedule, { scheduleId: onceId, at: planned });
  const user = { ...pendingMessageRow({ taskId: bot.taskId, text: "用户的话", mode: "queued" }) };
  assert.ok(pendingMessageOrder(user as never, message) < 0, "用户的话先送");
  const idle = { ...(await db.select().from(tasks).where(eq(tasks.id, bot.taskId)))[0]!, status: "done", activeTurnToken: null };
  assert.equal((await deliveryVerdictOf(message, idle, new Date())).verdict.action, "deliver");
  await call(`/api/bots/${bot.id}`, "PATCH", {}, { paused: true });
  assert.equal((await deliveryVerdictOf(message, idle, new Date())).verdict.action, "wait", "Bot 暂停：等它恢复");

  // Bot 暂停：周期的到点不触发、不消费。
  const minute = new Date();
  await db.update(schedules).set({ cron: `${minute.getMinutes()} ${minute.getHours()} * * *` }).where(eq(schedules.id, cronId));
  await fireBotSchedule(await scheduleRow(cronId), minute);
  assert.equal((await firedOf(cronId)).length, 0, "暂停的 Bot 不触发");
  assert.equal((await scheduleRow(cronId)).lastRunAt, null, "也不消费这一班");
  await call(`/api/bots/${bot.id}`, "PATCH", {}, { paused: false });
  await fireBotSchedule(await scheduleRow(cronId), minute);
  await fireBotSchedule(await scheduleRow(cronId), minute);
  const cronFired = await firedOf(cronId);
  assert.equal(cronFired.length, 1, "同一分钟只落一条");
  assert.match(cronFired[0]!.text, /周期定时（cron \d+ \d+ \* \* \*）/);
  assert.equal((await scheduleRow(cronId)).enabled, true, "周期的跑过照旧开着");
  // 暂停这条定时：到点落下还没送的那条撤回；会话时间线留一句。
  await call(`/api/bot-turn/schedules/${cronId}`, "PATCH", AS_BOT, { enabled: false });
  assert.equal((await firedOf(cronId))[0]!.status, "canceled");

  // 会话里那一回合带着是哪条定时（前端画时钟），真人的话不会带。
  const out = new PassThrough();
  let written = "";
  out.on("data", (chunk) => { written += String(chunk); });
  recordUserConversationTurn({
    taskId: bot.taskId, sessionId: "s-x", role: "single", agentType: "claude", out, text: message.text, at: new Date().toISOString(),
    bySystem: true, botSchedule: options.botSchedule,
  });
  recordUserConversationTurn({
    taskId: bot.taskId, sessionId: "s-x", role: "single", agentType: "claude", out, text: "真人", at: new Date().toISOString(),
    botSchedule: options.botSchedule,
  });
  const segs = parseSessionOutput(written).filter((seg) => seg.kind === "user");
  assert.deepEqual(segs.map((seg) => seg.kind === "user" ? seg.botSchedule : null), [{ scheduleId: onceId, at: planned }, undefined]);

  // ④ 账本：送进对话那一笔记「定时：<指令>」；用户自己排的定时消息不算。
  const userTimed = { ...pendingMessageRow({ taskId: bot.taskId, text: "我自己定时说的话", mode: "timed", sendAt: new Date() }), deliveringSince: at };
  await db.insert(scheduledMessages).values(userTimed);
  await db.update(scheduledMessages).set({ deliveringSince: at }).where(eq(scheduledMessages.id, message.id));
  await markSent([{ ...message, deliveringSince: at }, userTimed]);
  const ran = await db.select().from(botLedger).where(and(eq(botLedger.botId, bot.id), eq(botLedger.kind, "schedule_ran")));
  assert.deepEqual(ran.map((row) => row.summary), ["定时：提醒用户看 CI"]);

  // 删：还没送的那条撤回。
  const again = new Date(Date.now() - 10_000).toISOString();
  assert.equal((await call(`/api/bot-turn/schedules/${onceId}`, "PATCH", AS_BOT, { at: later(30) })).body.enabled, true);
  await db.update(schedules).set({ at: again }).where(eq(schedules.id, onceId));
  await fireBotSchedule(await scheduleRow(onceId), new Date());
  const refired = (await firedOf(onceId)).filter((row) => row.status === "pending");
  assert.equal(refired.length, 1, "改了时间重新排上，到点照落");
  assert.equal((await call(`/api/bot-turn/schedules/${onceId}`, "DELETE", AS_BOT)).status, 200);
  assert.equal((await firedOf(onceId)).filter((row) => row.status === "pending").length, 0, "删掉的定时，还没送的那条撤回");
}

// ── ⑤ 查工作回顾 ──────────────────────────────────────────────────────────
{
  const dayStart = (day: string, hour: number) => new Date(`${day}T${String(hour).padStart(2, "0")}:00:00`).toISOString();
  const shift = (days: number) => {
    const d = new Date();
    d.setDate(d.getDate() + days);
    return localDay(d);
  };
  const ready = shift(-2);
  const pending = shift(-1);
  await db.insert(tasks).values([
    { id: "r-1", projectId: "p-a", title: "修登录页", body: "", status: "done", createdAt: dayStart(ready, 9), updatedAt: at },
    { id: "r-2", projectId: "p-a", title: "接支付回调", body: "", status: "failed", createdAt: dayStart(pending, 9), updatedAt: at },
    { id: "r-3", projectId: "p-b", title: "看不见的项目里的活", body: "", status: "done", createdAt: dayStart(pending, 9), updatedAt: at },
  ] as never);
  await db.insert(sessions).values([
    { id: "ss-1", taskId: "r-1", role: "single", agentType: "claude", executor: "claude", startedAt: dayStart(ready, 9) },
    { id: "ss-2", taskId: "r-2", role: "single", agentType: "claude", executor: "claude", startedAt: dayStart(pending, 9) },
  ] as never);
  await db.insert(sessionTurns).values([
    { id: "st-1", sessionId: "ss-1", taskId: "r-1", startedAt: dayStart(ready, 10), endedAt: dayStart(ready, 11) },
    { id: "st-2", sessionId: "ss-2", taskId: "r-2", startedAt: dayStart(pending, 10), endedAt: dayStart(pending, 11) },
  ] as never);
  // 整理完的那天：回合记过账、事和关键决策都在、那天收过口。没整理完的那天：回合还没整理。
  await db.insert(retroUnits).values({
    key: `turn:ss-1:${dayStart(ready, 10)}`, taskId: "r-1", projectId: "p-a", at: dayStart(ready, 11), day: ready, status: "done",
    eventKey: "e-1", note: null, processedAt: at,
  });
  await db.insert(retroEvents).values({
    key: "e-1", projectId: "p-a", title: "登录页改版", summary: "按钮错位", state: "done", firstDay: ready, lastDay: pending,
    mergedInto: null, factAt: at, createdAt: at, updatedAt: at,
  });
  await db.insert(retroEventDays).values([
    { eventKey: "e-1", day: ready, gist: "修好了按钮", open: null, steps: "[]", factAt: at, updatedAt: at },
    { eventKey: "e-1", day: pending, gist: "半截的那天", open: null, steps: "[]", factAt: at, updatedAt: at },
  ]);
  await db.insert(retroEventTasks).values({ eventKey: "e-1", taskId: "r-1" });
  await db.insert(retroDecisions).values([
    { id: "d-1", projectId: "p-a", eventKey: "e-1", taskId: "r-1", day: ready, time: "10:30", who: "you", decision: "按钮改成两列", why: "窄屏挤", instead: null, status: "kept", createdAt: at },
    { id: "d-2", projectId: "p-a", eventKey: "e-1", taskId: "r-1", day: ready, time: "10:40", who: "you", decision: "只是候选", why: "", instead: null, status: "candidate", createdAt: at },
  ]);
  await db.insert(retroDays).values({ projectId: "p-a", day: ready, dirty: false, consolidatedAt: at });

  const retro = (query: string, headers: Record<string, string> = AS_BOT) => call(`/api/bot-turn/retro${query}`, "GET", headers);
  assert.equal((await retro(`?day=${ready}`, {})).status, 403, "只有 Bot 能用");
  assert.equal((await retro("?since=2026-01-01&until=2026-03-01")).status, 400, "一次至多 31 天");
  assert.equal((await retro(`?since=${pending}&until=${ready}`)).status, 400, "倒着给");

  const both = await retro(`?since=${ready}&until=${pending}`);
  assert.equal(both.status, 200, both.text);
  assert.deepEqual(both.body.readyDays, [ready]);
  assert.deepEqual(both.body.pendingDays, [pending]);
  assert.match(String(both.body.note), /回顾还没整理完/);
  const events = both.body.events as { key: string; days: Record<string, unknown> }[];
  assert.deepEqual(events.map((event) => event.key), ["e-1"]);
  assert.deepEqual(Object.keys(events[0]!.days), [ready], "没整理完那天的半截经过摘掉");
  assert.deepEqual((both.body.decisions as { id: string }[]).map((decision) => decision.id), ["d-1"], "只给关键决策");
  assert.deepEqual(Object.keys(both.body.tasks as object), ["r-1"]);
  const fallback = both.body.fallback as { day: string; tasks: { id: string; projectName: string }[] }[];
  assert.deepEqual(fallback.map((entry) => entry.day), [pending]);
  assert.deepEqual(fallback[0]!.tasks.map((task) => task.id), ["r-2"], "退回那天的任务，看不见的项目不列");
  assert.equal(fallback[0]!.tasks[0]!.projectName, "alpha");

  const readyOnly = await retro(`?day=${ready}`);
  assert.equal(readyOnly.body.note, null);
  assert.deepEqual(readyOnly.body.fallback, []);
  assert.equal((await retro(`?day=${ready}&q=${encodeURIComponent("不相干")}`)).body.events instanceof Array, true);
  assert.equal(((await retro(`?day=${ready}&q=${encodeURIComponent("不相干")}`)).body.events as unknown[]).length, 0, "关键词筛");
  assert.equal(((await retro(`?day=${pending}&q=${encodeURIComponent("登录")}`)).body.fallback as { tasks: unknown[] }[])[0]!.tasks.length, 0, "退回的任务也按关键词筛");
  assert.equal(((await retro(`?day=${ready}&projects=p-b`)).body.events as unknown[]).length, 0, "点名看不见的项目当不存在");
  // 收口之后那天算整理完；今天只要有动静、还没过零点收口就算没整理完。
  await db.insert(retroDays).values({ projectId: "p-a", day: today, dirty: true, consolidatedAt: null });
  assert.deepEqual((await retro("")).body.pendingDays, [today], "不给日期就是今天");
  // 放开看得见的项目：那个项目的活也列出来。
  await call(`/api/bots/${bot.id}`, "PATCH", {}, { visibleProjectIds: null });
  const wide = await retro(`?day=${pending}`);
  assert.deepEqual((wide.body.fallback as { tasks: { id: string }[] }[])[0]!.tasks.map((task) => task.id).sort(), ["r-2", "r-3"]);
}

// ── ⑥ 删 Bot ──────────────────────────────────────────────────────────────
{
  await call(`/api/bots/${bot.id}`, "PATCH", {}, { paused: true });
  await db.update(tasks).set({ status: "done", activeTurnToken: null }).where(eq(tasks.id, bot.taskId));
  const removed = await call(`/api/bots/${bot.id}`, "DELETE");
  assert.equal(removed.status, 200, removed.text);
  assert.equal((await db.select().from(schedules).where(eq(schedules.taskId, bot.taskId))).length, 0, "定时一起删");
}

console.log("bot schedule ok");
await new Promise((resolve) => setTimeout(resolve, 200));
await releaseTmpDb();
rmSync(stage, { recursive: true, force: true });
process.exit(0);
