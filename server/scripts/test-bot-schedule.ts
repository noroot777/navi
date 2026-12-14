// Bot 的定时与查工作回顾（docs/bots.md §5、§6「用户的工作回顾」）。
//
// 钉的是这几件事，接口一律走真 Request 打进 `authGate → resourceGate → botWriteGate → personalWriteGate → 路由`：
//   ① cron 写法校验、下一次运行、一天几次；任务卡片的写法能切开；
//   ② Bot 建 / 列 / 改 / 暂停 / 删自己的定时：时间、指令、密度、上限都校验；别的身份 403；主人走 /bots/:id/schedules；
//      任务自己那一条「到点重跑」的接口看不见、改不着 Bot 的定时；
//   ③ 到点：往对话托盘落一条系统代写的定时消息（来源 bot-schedule:<id>:<代次>、原定时刻、正文开头【定时】），跟消费这一班
//      同一笔；同一分钟不落第二条、一次性只落一次；Bot 暂停不触发也不消费，恢复后照送；投递时等 Bot 恢复、排在用户的话后面，
//      会话里记下是哪条定时（前端画时钟）；停掉 / 改时间 / 改指令 / 删掉的定时，到点落下还没送的那条撤回；
//      tick 读到的旧行在接口改完配置之后才去触发：不落旧指令、不消费新配置的班次；躲过撤回的那条（正在送、或者撤回没
//      做成）在投递判定和真起回合之前那道闸按代次拦下；配置没变的修改（重复启用、原样再存，包括早就过了的一次性原时间）不加代次、不撤回、不重跑这一班、不按新排期校验；
//      一次性的时刻要写明时区；
//   ④ 账本：定时消息送进对话记一笔「定时：<这一条里的指令>」，之后再改定时也不变；用户自己在对话上排的定时消息不算；
//   ⑤ 查工作回顾：整理完的日子给事和关键决策（跟 /retro/events、/retro/decisions 同一份），没整理完的日子退回那天的
//      任务列表并写明 —— 「整理完」要每日收口跑过那天，今天只建了任务、回合还在跑也算没整理完；回合按实际占的那段时间
//      跟每天重叠，「有动静」和「没整理完」同一份区间（跨零点、跨整天的回合整理之前占到的每天都没整理完），收尾没写成的
//      老回合只算开始那一刻、任务换会话重跑也不替它补；还在跑认写端的活动登记（团队队首那一轮还在跑、补的话排在后面，
//      队首那一轮照样算）；只有审查结论收尾的任务
//      也在退回的列表里；关键词只在整理完那几天里找；只看 Bot 看得见的项目；点名项目、日子范围、日历上没有的日子 400；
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
const { bus } = await import("../src/bus.js");
// 定时面板靠 bot.schedules 追平（建、改、删、到点跑掉一班都发）：记下每一次，各处数一数。
let scheduleSignals = 0;
bus.subscribe((event) => { if (event.type === "bot.schedules") scheduleSignals += 1; });
const { deliveryOptions, botAutoWake } = await import("../src/pending-verdict.js");
const { deliveryVerdictOf } = await import("../src/pending-delivery-facts.js");
const { pendingMessageOrder } = await import("../src/pending-monitor-batch.js");
const { markSent, pendingMessageRow } = await import("../src/pending-messages.js");
const { recordUserConversationTurn } = await import("../src/conversation-turn.js");
const { parseSessionOutput } = await import("@navi/shared/session-output");
const { cronError, cronMinGapMinutes, nextCronRun } = await import("@navi/shared/cron");
const { botScheduleOriginOf, botScheduleOrigin, BOT_SCHEDULE_MAX } = await import("@navi/shared/bot-schedule");
const { monitorWakeGuard } = await import("../src/pending-verdict.js");
const { freeReviewRounds, freeReviewRuns } = await import("../src/db/schema-free-workflow.js");
const { retroMeta } = await import("../src/db/schema.js");
const { botTaskRef, splitBotTaskRefs } = await import("@navi/shared/bot");
const { localDay } = await import("@navi/shared/retro");
const { markTurnActive } = await import("../src/session-turn-registry.js");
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
  assert.equal(cronMinGapMinutes("0 9 * * *"), 1440);
  assert.equal(cronMinGapMinutes("*/15 * * * *"), 15);
  assert.equal(cronMinGapMinutes("* 9 * * *"), 1, "一天总共 60 次，但挨着跑");
  assert.equal(cronMinGapMinutes("0,1 9 * * *"), 1);
  assert.equal(cronMinGapMinutes("55 23,0 * * *"), 60, "跨零点那一段也算");
  const from = new Date(2026, 11, 14, 9, 0, 30); // 周一 09:00:30
  assert.deepEqual(nextCronRun("0 9 * * 1-5", from), new Date(2026, 11, 15, 9, 0), "当分钟不算，下一次是明天");
  assert.deepEqual(nextCronRun("30 9 * * *", from), new Date(2026, 11, 14, 9, 30));
  assert.deepEqual(nextCronRun("0 10 * * 6", from), new Date(2026, 11, 19, 10, 0), "周六");
  assert.equal(nextCronRun("0 9 30 2 *", from), null, "2 月没有 30 日");
  assert.deepEqual(botScheduleOriginOf(botScheduleOrigin("s_1", 3)), { scheduleId: "s_1", revision: 3 });
  assert.equal(botScheduleOriginOf("bot-schedule:s1"), null, "没有代次的不认");
  assert.equal(botScheduleOriginOf("monitor:x"), null);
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
const firedOf = async (id: string) => (await db.select().from(scheduledMessages))
  .filter((row) => botScheduleOriginOf(row.origin)?.scheduleId === id);

// ── ② 建、列、改、删 ───────────────────────────────────────────────────────
let onceId = "";
let cronId = "";
{
  const create = (body: unknown, headers = AS_BOT) => call("/api/bot-turn/schedules", "POST", headers, body);
  assert.equal((await create({ kind: "once", at: later(60), message: "x" }, {})).status, 403, "只有 Bot 的回合凭证能建");
  assert.equal((await create({ kind: "once", at: later(-1), message: "x" })).status, 400, "一次性的时间要在将来");
  assert.equal((await create({ kind: "once", at: "明天", message: "x" })).status, 400);
  const naive = new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d+Z$/, "");
  assert.match((await create({ kind: "once", at: naive, message: "x" })).text, /带时区/, "不写时区的时刻拒收（按服务器时区解释会差几个钟头）");
  assert.equal((await create({ kind: "cron", cron: "0 25 * * *", message: "x" })).status, 400);
  assert.match((await create({ kind: "cron", cron: "*/5 * * * *", message: "x" })).text, /15 分钟/, "太密的拒收");
  assert.match((await create({ kind: "cron", cron: "* 9 * * *", message: "x" })).text, /15 分钟/, "一天次数不多、但挨着跑的也拒收");
  assert.equal((await create({ kind: "cron", cron: "0 9 * * *", message: "  " })).status, 400, "指令必填");
  assert.equal((await create({ kind: "cron", cron: "0 9 * * *", message: "x".repeat(501) })).status, 400);
  assert.equal((await create({ kind: "weekly", message: "x" })).status, 400);

  const signalsBefore = scheduleSignals;
  const once = await create({ kind: "once", at: later(60), message: "提醒用户看 CI" });
  assert.equal(once.status, 201, once.text);
  assert.equal(scheduleSignals, signalsBefore + 1, "建了就发 bot.schedules");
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
  // 按建的先后列；同一毫秒建的两条再按 id，所以这里只比集合。
  assert.deepEqual(listed.list.map((item) => item.id).sort(), [onceId, cronId].sort());
  assert.deepEqual((await call(`/api/bots/${bot.id}/schedules`, "GET")).list.map((item) => item.id), listed.list.map((item) => item.id), "主人看得到同一份");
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
  const beforePatch = scheduleSignals;
  assert.equal((await patch(cronId, { message: "总结昨天的任务" })).body.message, "总结昨天的任务");
  assert.equal(scheduleSignals, beforePatch + 1, "改了就发");
  await patch(cronId, { message: "总结昨天的任务" });
  assert.equal(scheduleSignals, beforePatch + 1, "原样再存一遍什么都没变，不发");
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
  const beforeDelete = scheduleSignals;
  for (const id of extra) assert.equal((await call(`/api/bot-turn/schedules/${id}`, "DELETE", AS_BOT)).status, 200);
  assert.equal(scheduleSignals, beforeDelete + extra.length, "删一条发一次");
  assert.equal((await call(`/api/bot-turn/schedules/${extra[0]}`, "DELETE", AS_BOT)).status, 404);
}

// ── ③ 到点 ────────────────────────────────────────────────────────────────
{
  // 一次性：时间改到刚过去（绕开「要在将来」那道校验，只为让它到点）。
  const planned = new Date(Date.now() - 30_000).toISOString();
  await db.update(schedules).set({ at: planned }).where(eq(schedules.id, onceId));
  const now = new Date();
  const beforeFire = scheduleSignals;
  await fireBotSchedule(await scheduleRow(onceId), now);
  await fireBotSchedule(await scheduleRow(onceId), now);
  const fired = await firedOf(onceId);
  assert.equal(fired.length, 1, "一次性只落一条");
  assert.equal(scheduleSignals, beforeFire + 1, "跑掉一班发一次（第二下没消费到，不发）");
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
  // 原样再给一遍原来的时间（早就过了）不算改时间：不按新排期校验、不重新排上、不撤回落下的那条。
  for (const body of [{ kind: "once", at: planned, message: "提醒用户看 CI", enabled: false }, { at: planned }]) {
    const same = await call(`/api/bot-turn/schedules/${onceId}`, "PATCH", AS_BOT, body);
    assert.equal(same.status, 200, same.text);
    assert.equal(same.body.enabled, false, "没有顺带恢复");
  }
  assert.equal((await firedOf(onceId))[0]!.status, "pending");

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
  // 配置没变的修改（重复启用、原样再存一遍指令 / 时间，Bot 和主人两头）什么都不动：落下等着送的那一班不撤，这一分钟也不再跑一次。
  const settled = await scheduleRow(cronId);
  for (const [path, headers] of [[`/api/bot-turn/schedules/${cronId}`, AS_BOT], [`/api/bots/${bot.id}/schedules/${cronId}`, {}]] as const) {
    for (const body of [{ enabled: true }, { message: settled.message }, { cron: settled.cron }, { kind: "cron", cron: settled.cron, message: settled.message, enabled: true }]) {
      const same = await call(path, "PATCH", headers, body);
      assert.equal(same.status, 200, same.text);
    }
  }
  const unchanged = await scheduleRow(cronId);
  assert.deepEqual([unchanged.revision, unchanged.lastRunAt], [settled.revision, settled.lastRunAt], "代次、跑过的记录都不动");
  assert.equal((await firedOf(cronId))[0]!.status, "pending", "落下的那一班还在");
  await fireBotSchedule(unchanged, minute);
  assert.equal((await firedOf(cronId)).length, 1, "也不会再落一条");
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

  // 配置代次：tick 先读了行、接口抢先改了配置（推迟一小时并改指令），旧那一行既不落旧指令，也不消费新配置的班次。
  const raced = await call("/api/bot-turn/schedules", "POST", AS_BOT, { kind: "once", at: later(1), message: "旧指令" });
  const racedId = String(raced.body.id);
  await db.update(schedules).set({ at: new Date(Date.now() - 5_000).toISOString() }).where(eq(schedules.id, racedId));
  const seen = await scheduleRow(racedId);
  assert.equal((await call(`/api/bot-turn/schedules/${racedId}`, "PATCH", AS_BOT, { at: later(60), message: "新指令" })).status, 200);
  await fireBotSchedule(seen, new Date());
  assert.equal((await firedOf(racedId)).length, 0, "旧行落不下");
  const kept = await scheduleRow(racedId);
  assert.deepEqual([kept.enabled, kept.lastRunAt, kept.message, kept.revision], [true, null, "新指令", seen.revision + 1], "新配置的班次还在");

  // 到点落下之后只改了指令：还没送的那条撤回（送出去的永远是此刻这份配置的那一句）。
  const fireNow = async () => {
    await db.update(schedules).set({ at: new Date(Date.now() - 5_000).toISOString() }).where(eq(schedules.id, racedId));
    await fireBotSchedule(await scheduleRow(racedId), new Date());
    return (await firedOf(racedId)).find((row) => row.status === "pending")!;
  };
  const first = await fireNow();
  assert.match(first.text, /要做的事：新指令$/, "指令在正文最后");
  await call(`/api/bot-turn/schedules/${racedId}`, "PATCH", AS_BOT, { message: "再改一次" });
  assert.equal((await firedOf(racedId)).find((row) => row.id === first.id)!.status, "canceled");

  // 正在送（带着租约）的那条躲过了撤回：投递判定取消它，真起回合之前那道闸也拦下。
  await call(`/api/bot-turn/schedules/${racedId}`, "PATCH", AS_BOT, { at: later(30) });
  const leased = { ...(await fireNow()), deliveringSince: at };
  await db.update(scheduledMessages).set({ deliveringSince: at }).where(eq(scheduledMessages.id, leased.id));
  assert.equal((await deliveryVerdictOf(leased, idle, new Date())).verdict.action, "deliver", "配置没变照送");
  assert.equal(await monitorWakeGuard(leased)!(), null);
  await call(`/api/bot-turn/schedules/${racedId}`, "PATCH", AS_BOT, { message: "第三版" });
  assert.equal((await firedOf(racedId)).find((row) => row.id === leased.id)!.status, "pending", "在送的不撤");
  const stale = await deliveryVerdictOf(leased, idle, new Date());
  assert.equal(stale.verdict.action, "cancel");
  assert.match(await monitorWakeGuard(leased)!() ?? "", /改过/, "起回合之前拦下");
  // 改配置和撤回之间进程没了（只加了代次、没撤）：投递判定照样拦下。
  await db.update(scheduledMessages).set({ deliveringSince: null }).where(eq(scheduledMessages.id, leased.id));
  await db.update(schedules).set({ revision: kept.revision + 9 }).where(eq(schedules.id, racedId));
  assert.equal((await deliveryVerdictOf({ ...leased, deliveringSince: null }, idle, new Date())).verdict.action, "cancel");
  // 账本记的是这一条里送的那句（「再改一次」那版落下的），不是定时此刻的「第三版」。
  await db.update(scheduledMessages).set({ deliveringSince: at }).where(eq(scheduledMessages.id, leased.id));
  await markSent(leased);
  const logged = await db.select().from(botLedger).where(and(eq(botLedger.botId, bot.id), eq(botLedger.kind, "schedule_ran")));
  assert.equal(logged.at(-1)!.summary, "定时：再改一次");
  await call(`/api/bot-turn/schedules/${racedId}`, "DELETE", AS_BOT);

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
  assert.equal((await retro("?day=2026-02-30")).status, 400, "日历上没有的日子");
  assert.equal((await retro("?since=2026-13-01")).status, 400);
  // 每日收口还没跑过那天：整理完的证据不够，照样算没整理完。
  assert.deepEqual((await retro(`?day=${ready}`)).body.pendingDays, [ready], "收口没跑过不算整理完");
  await db.insert(retroMeta).values({ key: "daily_ran_on", value: today });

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
  // 关键词只在整理完的那几天里找：只有没整理完那天的经过里有「半截」，整理完的那天不该因此冒出来。
  assert.equal(((await retro(`?since=${ready}&until=${pending}&q=${encodeURIComponent("半截")}`)).body.events as unknown[]).length, 0);
  // 今天：只建了一条任务（还没有收尾的回合）、另一条的回合还在跑 —— 都算动静，今天还没收口，没整理完。
  assert.deepEqual((await retro("")).body.pendingDays, [], "今天没动静：空的就是整理完");
  // 回合按实际占的那段时间算，「有动静」和「没整理完」用同一份区间：
  //   · 昨晚开始、今天还在跑的那条：今天、昨天都算动静，整理之前两天都没整理完；收尾了、还没整理照样没整理完；
  //   · 跨了一整天的长回合，中间那天也算它，而且没整理之前那天不算整理完（不靠别的标记）；
  //   · 收尾那一下没写成的老回合：只算开始那一刻；任务后来换了一条会话重跑，也不替它把区间补到此刻。
  const night = new Date(`${pending}T23:30:00`).toISOString();
  const old = dayStart(shift(-10), 10);
  await db.insert(tasks).values([
    { id: "r-7", projectId: "p-a", title: "跨零点在跑的", body: "", status: "running", createdAt: dayStart(shift(-10), 9), updatedAt: at },
    { id: "r-8", projectId: "p-a", title: "收尾没写成的老回合", body: "", status: "done", createdAt: dayStart(shift(-10), 9), updatedAt: at },
    { id: "r-9", projectId: "p-a", title: "跑了一整天", body: "", status: "done", createdAt: dayStart(shift(-10), 9), updatedAt: at },
  ] as never);
  await db.insert(sessions).values([
    { id: "ss-7", taskId: "r-7", role: "single", agentType: "claude", executor: "claude", startedAt: night, turnStartedAt: night },
    { id: "ss-8", taskId: "r-8", role: "single", agentType: "claude", executor: "claude", startedAt: old, turnStartedAt: old },
    { id: "ss-9", taskId: "r-9", role: "single", agentType: "claude", executor: "claude", startedAt: dayStart(shift(-9), 22) },
  ] as never);
  await db.insert(sessionTurns).values([
    { id: "st-7", sessionId: "ss-7", taskId: "r-7", startedAt: night, endedAt: null },
    { id: "st-8", sessionId: "ss-8", taskId: "r-8", startedAt: old, endedAt: null },
    { id: "st-9", sessionId: "ss-9", taskId: "r-9", startedAt: dayStart(shift(-9), 22), endedAt: dayStart(shift(-7), 2) },
  ] as never);
  // 还在跑 = 写端的活动登记里有它（开跑时登记、收尾注销）；收尾没写成的老行不在册。
  markTurnActive({ sessionId: "ss-7", taskId: "r-7", startedAt: night });
  const fallbackIds = (reply: Reply) => (reply.body.fallback as { tasks: { id: string }[] }[]).map((entry) => entry.tasks.map((task) => task.id));
  const overnight = await retro("");
  assert.deepEqual(overnight.body.pendingDays, [today], "跨零点在跑：今天没整理完");
  assert.deepEqual(fallbackIds(overnight), [["r-7"]], "老回合不算今天的动静");
  // 昨天：别的都整理过了（r-2 那一轮记了账），只剩跨零点那一轮。
  const doneUnit = (key: string, taskId: string, day: string) => ({
    key, taskId, projectId: "p-a", at, day, status: "done", eventKey: null, note: null, processedAt: at,
  });
  await db.insert(retroUnits).values(doneUnit(`turn:ss-2:${dayStart(pending, 10)}`, "r-2", pending));
  const yesterday = async () => (await retro(`?day=${pending}`)).body.pendingDays;
  assert.deepEqual(await yesterday(), [pending], "跨零点还在跑：昨天也没整理完");
  // 团队调度台：队首那一轮还在跑时补了一句话，排在它后面 —— 会话行上的当前回合起点改成了后面那一轮，登记里两轮都在。
  await db.update(sessions).set({ turnStartedAt: at }).where(eq(sessions.id, "ss-7"));
  await db.insert(sessionTurns).values({ id: "st-7b", sessionId: "ss-7", taskId: "r-7", startedAt: at, endedAt: null } as never);
  markTurnActive({ sessionId: "ss-7", taskId: "r-7", startedAt: at });
  assert.deepEqual(await yesterday(), [pending], "补一句话排在后面，队首那一轮照样算还在跑");
  assert.deepEqual(fallbackIds(await retro(`?day=${pending}`)), [["r-7", "r-2"]]);
  await db.update(sessionTurns).set({ endedAt: at }).where(eq(sessionTurns.id, "st-7"));
  assert.deepEqual(await yesterday(), [pending], "今天收尾了、还没整理：昨天照样没整理完");
  await db.insert(retroUnits).values(doneUnit(`turn:ss-7:${night}`, "r-7", today));
  assert.deepEqual(await yesterday(), [], "整理过了才算");
  await db.delete(retroUnits).where(eq(retroUnits.key, `turn:ss-2:${dayStart(pending, 10)}`));
  await db.update(sessionTurns).set({ endedAt: null }).where(eq(sessionTurns.id, "st-7"));
  // 长回合的中间那天：没整理就没整理完，退回的列表里有它；老回合（开始在更早）不在。
  const middle = await retro(`?day=${shift(-8)}`);
  assert.deepEqual(middle.body.pendingDays, [shift(-8)], "长回合没整理，中间那天也没整理完");
  assert.deepEqual(fallbackIds(middle), [["r-9"]]);
  // 老回合的任务换一条会话重跑：旧会话没收尾、旧行还开着，也不算它一路跑到了现在。
  await db.update(tasks).set({ status: "running" }).where(eq(tasks.id, "r-8"));
  await db.insert(sessions).values({ id: "ss-8b", taskId: "r-8", role: "single", agentType: "claude", executor: "claude", startedAt: at, turnStartedAt: at } as never);
  await db.insert(sessionTurns).values({ id: "st-8b", sessionId: "ss-8b", taskId: "r-8", startedAt: at, endedAt: null } as never);
  markTurnActive({ sessionId: "ss-8b", taskId: "r-8", startedAt: at });
  assert.deepEqual(fallbackIds(await retro(`?day=${shift(-8)}`)), [["r-9"]], "重跑不替旧回合补区间");
  await db.insert(tasks).values([
    { id: "r-4", projectId: "p-a", title: "今天刚建的", body: "", status: "backlog", createdAt: at, updatedAt: at },
    { id: "r-6", projectId: "p-a", title: "今天在跑的", body: "", status: "running", createdAt: dayStart(ready, 8), updatedAt: at },
  ] as never);
  await db.insert(sessions).values({ id: "ss-6", taskId: "r-6", role: "single", agentType: "claude", executor: "claude", startedAt: at } as never);
  await db.insert(sessionTurns).values({ id: "st-6", sessionId: "ss-6", taskId: "r-6", startedAt: at, endedAt: null } as never);
  const now = await retro("");
  assert.deepEqual(now.body.pendingDays, [today], "不给日期就是今天");
  assert.deepEqual((now.body.fallback as { tasks: { id: string }[] }[])[0]!.tasks.map((task) => task.id).sort(), ["r-4", "r-6", "r-7", "r-8"]);
  // 那天只有审查结论收尾的老任务：判成没整理完，退回的列表里也有它。
  const older = shift(-5);
  const reviewDay = shift(-3);
  await db.insert(tasks).values({ id: "r-5", projectId: "p-a", title: "老任务的审查", body: "", status: "done", createdAt: dayStart(older, 9), updatedAt: at } as never);
  await db.insert(freeReviewRuns).values({
    id: "run-5", taskId: "r-5", reviewerName: "r", agentType: "claude", checkMode: "free", status: "passed", createdAt: at, updatedAt: at,
  } as never);
  await db.insert(freeReviewRounds).values({
    id: "round-5", runId: "run-5", round: 1, status: "passed", conclusion: "通过", startedAt: dayStart(reviewDay, 9), endedAt: dayStart(reviewDay, 10),
  } as never);
  const reviewed = await retro(`?day=${reviewDay}`);
  assert.deepEqual(reviewed.body.pendingDays, [reviewDay]);
  assert.deepEqual((reviewed.body.fallback as { tasks: { id: string }[] }[])[0]!.tasks.map((task) => task.id), ["r-5"]);
  // 放开看得见的项目：那个项目的活也列出来。
  await call(`/api/bots/${bot.id}`, "PATCH", {}, { visibleProjectIds: null });
  const wide = await retro(`?day=${pending}`);
  assert.deepEqual((wide.body.fallback as { tasks: { id: string }[] }[])[0]!.tasks.map((task) => task.id).sort(), ["r-2", "r-3", "r-7"], "昨晚开始的回合在昨天也算");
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
