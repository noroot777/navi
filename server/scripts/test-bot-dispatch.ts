// Bot 派活、回报与账本（docs/bots.md §4、§6「账本」）。
//
// 钉的是这几件事，接口一律走真 Request 打进 `authGate → resourceGate → botWriteGate → personalWriteGate → 路由`：
//   ① 派活：只能派进看得见的项目；建出来是普通任务（来源 = Bot 的对话、主人的活、挂了开工请求）；
//      审查缺省带默认审查者的预约，Bot 可以说不审（"none"）或指定一位，指错了整条不建；
//      交给谁 = 这句话里 @ 的 > Bot 的派活默认 > 项目默认（行上留空）；@ 不换 Bot 自己；系统唤醒的回合没有 @；
//      原生引导插进去的那一句也算「这句话」（没送进去就放回上一句的）；暂停不拦人工派活；
//   ② 来源显示：任务带「Bot · 名字」；前端按天列它派过的任务；
//   ③ 回报（走系统通知的对账）：停到等验收上（审查没结论时不说）、失败（不管怎么落下来的）、提问（审查者问的也算）、
//      暂停任务上的审查结论各叫一次，进对话的待发送托盘；并发回来的并成一条，正在送的不碰，存量多条只往最早那条加；
//      不是 Bot 派的不叫；用户先验收了不叫。账本在事情落库时由库自己记（不等叫醒、用户手快也照记、不记第二遍）。
//      送的时候按每件事的身份核一遍：已经不是那一回的（旧问题被答掉又问了新的、验收了）作废不送；还是那一回、此刻
//      被遮住的（已完成 / 失败的任务上续聊在跑；失败的身份不随续聊刷新的结束时刻变，重试倒在启动检查上则是新的
//      一次）暂缓 —— 不取消，恢复了照送（对账催一把）；一批里有可送的照送，暂缓的
//      挪到下一条，不跟着 sent 掉；失败那一件写明重派要带的失败身份；
//      消息正文只有占位，托盘读接口读不到项目内容；送的时候按这一轮的可见项目展开、全看不见就取消；看不见的项目上
//      的事不叫；旧写法的回报不送不加、开机作废；用户的话排在前面；暂停时等着；
//   ④ 写闸：Bot 只能对自己派的任务答提问（必须带上回报里那一问的身份，旧答案答不到新问题上）、把失败的重派一次
//      （必须带上回报里那一次失败的身份，任务又跑过、又失败了一次就起不了、也不占「重派过」；成功才记账，没成功
//      撤掉「重派过」；/run 占住回合后再核一遍），验收 / 改任务一律 403；带同一个请求号重试回放上一次的答复，不重记账、
//      不重判重派；代答的账先写答了什么；
//   ⑤ 账本：Bot 自己查、主人按天查，形状不对 400；定时消息写成 sent 的那一笔记一次；多题 / 候选变了算新的一问；
//      删 Bot 账本一起删。
// 真的开跑被派活人「全部停下」按住（dispatch_hold_at），测试里不起任何执行器。
//
// 跑法（自带临时库）：
//   npm -w server run test:bot-dispatch
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireTmpDb, releaseTmpDb } from "./tmp-db.js";

const stage = mkdtempSync(join(tmpdir(), "navi-bot-dispatch-"));
process.env.NAVI_DB ||= join(stage, "bots.db");
process.env.NAVI_BOTS_DIR = join(stage, "bots");
requireTmpDb("test-bot-dispatch");

const { db, dbClient, ensureSchema } = await import("../src/db/index.js");
const { botTurnTargets } = await import("../src/db/schema-bots.js");
const { botLedger, botWakeItems, projects, reviewerProfiles, scheduledMessages, sessions, taskPrerequisiteLaunches, tasks } = await import("../src/db/schema.js");
const { and, eq, inArray } = await import("drizzle-orm");
const mode = await import("../src/auth/mode.js");
const { Hono } = await import("hono");
const { authGate } = await import("../src/auth/middleware.js");
const { resourceGate } = await import("../src/auth/resource-gate.js");
const { personalWriteGate } = await import("../src/auth/personal-gate.js");
const { botActionEffects, botWriteGate, BOT_ANSWER_NEEDS_OCCURRENCE, BOT_READ_ONLY, BOT_RETRY_FAILED_ONLY, BOT_RETRY_NEEDS_FAILURE, BOT_RETRY_ONCE, BOT_RETRY_STALE } = await import("../src/bot/gate.js");
const { requestReceipts } = await import("../src/request-receipts.js");
const { botById } = await import("../src/bot/registry.js");
const { splitBotMention } = await import("../src/bot/turn.js");
const { noteBotInputTarget } = await import("../src/bot/turn-target.js");
const { botWakeDeliveryText, botWakeFate, owedBotWake } = await import("../src/bot/wake.js");
const { SystemNotifier } = await import("../src/system-notify.js");
const { freeReviewRuns, freeWorkflowStates } = await import("../src/db/schema-free-workflow.js");
const { reserveRetry } = await import("../src/bot/ledger.js");
const { steerQueuedMessage } = await import("../src/task-steer.js");
const runs = await import("../src/runs.js");
const { setTaskQuestion } = await import("../src/task-question.js");
const { BOT_WAKE_ORIGIN, BOT_WAKE_PLACEHOLDER } = await import("@navi/shared/bot");
const { botScheduleOrigin } = await import("@navi/shared/bot-schedule");
const { ensureBotsSchema } = await import("../src/db/schema-bots.js");
const { localDay } = await import("@navi/shared/retro");
const { botAutoWake } = await import("../src/pending-verdict.js");
const { deliveryVerdictOf } = await import("../src/pending-delivery-facts.js");
const { pendingMessageOrder } = await import("../src/pending-monitor-batch.js");
const { markSent, pendingMessageRow } = await import("../src/pending-messages.js");
const { api } = await import("../src/routes.js");

await ensureSchema();
await mode.setInstanceMode("single", stage);

const at = new Date().toISOString();
const today = localDay(at);
for (const dir of ["repo-a", "repo-b"]) mkdirSync(join(stage, dir), { recursive: true });
await db.insert(projects).values([
  { id: "p-a", name: "alpha", repoPath: join(stage, "repo-a"), apiKeys: null, workflowId: null, createdAt: at },
  { id: "p-b", name: "beta", repoPath: join(stage, "repo-b"), apiKeys: null, workflowId: null, createdAt: at },
] as never);
await db.insert(tasks).values({ id: "t-a", projectId: "p-a", title: "用户自己建的", body: "", status: "failed", createdAt: at, updatedAt: at } as never);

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

const created = await call("/api/bots", "POST", {}, {
  name: "小助手", executor: { agentType: "claude" }, dispatchTarget: { agentType: "codex", executorId: null, model: null, reasoningEffort: null },
  visibleProjectIds: ["p-a"],
});
assert.equal(created.status, 201, created.text);
const bot = created.body as { id: string; taskId: string; name: string };
// 派出去的任务一律被派活人按住（「全部停下」）：测试里不真起执行器。
await db.update(tasks).set({ dispatchHoldAt: at }).where(eq(tasks.id, bot.taskId));
// Bot 正在一个回合里（拿着回合凭证）。对话在跑，唤醒消息只会排着，不会被送出去起执行器。
const TOKEN = "turn-1";
await db.update(tasks).set({ status: "running", activeTurnToken: TOKEN }).where(eq(tasks.id, bot.taskId));
const AS_BOT = { "x-navi-source-task-id": bot.taskId, "x-navi-turn-token": TOKEN };
// 派活带着引出它的那句话的方向身份；这一句（DIR）没 @。
const DIR = "dir-1";
await noteBotInputTarget(bot, DIR, null);
const dispatch = (body: Record<string, unknown>, headers = AS_BOT) =>
  call("/api/bot-turn/dispatch", "POST", headers, { directionToken: DIR, ...body });
const taskRow = async (id: string) => (await db.select().from(tasks).where(eq(tasks.id, id)))[0]!;
const ledgerKinds = async () => (await db.select().from(botLedger).where(eq(botLedger.botId, bot.id))).map((row) => row.kind).sort();

// ── ① 派活 ────────────────────────────────────────────────────────────────
{
  assert.equal((await dispatch({ projectId: "p-a", title: "x", body: "y" }, {})).status, 403, "只有 Bot 的回合凭证能派");
  assert.equal((await dispatch({ projectId: "p-b", title: "x", body: "y" })).status, 404, "看不见的项目派不进去");
  assert.equal((await dispatch({ projectId: bot.id, title: "x", body: "y" })).status, 404);
  assert.equal((await dispatch({ projectId: "p-a", title: "", body: "y" })).status, 400, "标题必填");
  assert.equal((await dispatch({ projectId: "p-a", title: "x", body: " " })).status, 400, "正文必填");
  // Bot 不能绕开派活工具自己建任务、改任务。
  assert.equal((await call("/api/tasks", "POST", AS_BOT, { projectId: "p-a", title: "绕路" })).status, 403);

  const first = await dispatch({ projectId: "p-a", title: "修登录页", body: "登录页按钮错位，修好并截图。" });
  assert.equal(first.status, 201, first.text);
  const row = await taskRow(String(first.body.id));
  assert.equal(row.projectId, "p-a");
  assert.equal(row.mode, "single");
  assert.equal(row.workflowMode, "free");
  assert.equal(row.dispatchedBy, bot.taskId, "来源记成 Bot 的对话");
  assert.match(row.creationOrigin ?? "", new RegExp(bot.taskId), "创建来源是 Bot 的回合");
  assert.equal(row.body, "登录页按钮错位，修好并截图。", "正文原样，不拼别的");
  assert.equal(row.agentType, "codex", "没 @ 就交给 Bot 的派活默认");
  assert.equal(row.useWorktree, false, "非 git 项目照项目口径不开工作区");
  const launch = await db.select().from(taskPrerequisiteLaunches).where(eq(taskPrerequisiteLaunches.taskId, row.id));
  assert.equal(launch.length, 1, "跟任务同一笔挂上开工请求");

  // @ 的执行器：从这一轮的参数里摘出来给派活用，Bot 自己不换。
  const split = await splitBotMention(bot.taskId, { agent: "claude", executorId: null, model: "opus", reasoningEffort: null, attachments: [] });
  assert.equal(split.opts.agent, undefined, "@ 不换 Bot 自己的执行器");
  assert.equal(split.opts.model, undefined);
  assert.deepEqual(split.opts.attachments, [], "别的参数原样");
  assert.deepEqual(split.mention, { agentType: "claude", executorId: null, model: "opus", reasoningEffort: null });
  assert.equal((await splitBotMention(bot.taskId, { agent: "claude", byBackend: true })).mention, null, "系统代写的回合没有「这句话」");
  assert.equal((await splitBotMention("t-a", { agent: "claude" })).opts.agent, "claude", "普通任务的 @ 照旧");

  // 交给谁按引出这次派活的那句话算：派活带上它的方向身份；不带、不认得的不派。
  assert.equal((await dispatch({ projectId: "p-a", title: "x", body: "y", directionToken: undefined })).status, 409, "不带身份不派");
  assert.equal((await dispatch({ projectId: "p-a", title: "x", body: "y", directionToken: "nobody" })).status, 409, "不认得的身份不派");
  await noteBotInputTarget(bot, "dir-2", split.mention);
  const mentioned = await dispatch({ projectId: "p-a", title: "跑一下测试", body: "跑 npm test。", directionToken: "dir-2" });
  const mentionedRow = await taskRow(String(mentioned.body.id));
  assert.equal(mentionedRow.agentType, "claude", "这句话 @ 了谁就交给谁");
  assert.equal(mentionedRow.model, "opus");

  // 下一句没 @、点「引导」原样插进正在跑的那一轮（不经 continueTask）。CLI 收下它之前，上一句引出的派活还在路上：
  // 取的是上一句的；新的一句没送进去只撤它自己那一行；送进去了，凭它的身份派的回到默认。
  const targetRows = () => db.select().from(botTurnTargets).where(eq(botTurnTargets.botId, bot.id));
  const newest = async () => (await targetRows()).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]!;
  const inFlight: string[] = [];
  const handle = { kill: () => {}, steer: async (_text: unknown) => {} };
  const steerOnce = async (text: string, fail: boolean) => {
    const message = pendingMessageRow({ taskId: bot.taskId, text, mode: "queued" });
    await db.insert(scheduledMessages).values(message);
    handle.steer = async () => {
      // 新的一句已经记下、CLI 还没收下：上一句引出的派活这时候到了。
      const late = await dispatch({ projectId: "p-a", title: `在路上-${inFlight.length}`, body: "上一句要的。", directionToken: "dir-2" });
      inFlight.push(String((await taskRow(String(late.body.id))).agentType));
      if (fail) throw new Error("provider 不收");
    };
    runs.trackRun(bot.taskId, handle as never);
    runs.bindNativeSteer(bot.taskId, handle as never, { agentType: "claude", record: () => {} } as never);
    try {
      return await steerQueuedMessage(message.id);
    } finally {
      runs.untrackRun(bot.taskId, handle as never);
      await db.update(scheduledMessages).set({ status: "canceled", deliveringSince: null }).where(eq(scheduledMessages.id, message.id));
    }
  };
  const rowsBefore = (await targetRows()).length;
  const refused = await steerOnce("这句没送进去", true);
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal((await targetRows()).length, rowsBefore, "没送进去：只撤它自己那一行");
  assert.equal((await newest()).directionToken, "dir-2");
  const steered = await steerOnce("再派一件，没 @", false);
  assert.equal(steered.ok, true, JSON.stringify(steered));
  assert.deepEqual(inFlight, ["claude", "claude"], "上一句引出的派活，新的一句插进来时也照上一句交给谁");
  const steeredToken = (await newest()).directionToken;
  assert.notEqual(steeredToken, "dir-2");
  assert.equal((await newest()).target, null, "引导送进去的这一句没 @");
  assert.equal((await taskRow(String((await dispatch({ projectId: "p-a", title: "a", body: "b", directionToken: steeredToken })).body.id))).agentType, "codex", "凭这一句的身份派：回到派活默认");
  assert.equal((await taskRow(String((await dispatch({ projectId: "p-a", title: "迟到", body: "b", directionToken: "dir-2" })).body.id))).agentType, "claude", "上一句的迟到派活还是上一句的");
  assert.equal((await call(`/api/bots/${bot.id}`, "PATCH", {}, { dispatchTarget: null })).status, 200);
  const bare = await taskRow(String((await dispatch({ projectId: "p-a", title: "c", body: "d" })).body.id));
  assert.equal(bare.agentType, null, "都没有就留空，交给项目自己的默认");

  // 暂停只停定时和自动唤醒：用户自己在对话里要它派的照派。
  await call(`/api/bots/${bot.id}`, "PATCH", {}, { paused: true });
  assert.equal((await dispatch({ projectId: "p-a", title: "e", body: "f" })).status, 201, "暂停不拦人工派活");
  await call(`/api/bots/${bot.id}`, "PATCH", {}, { paused: false });
}

const dispatched = (await db.select().from(tasks).where(eq(tasks.dispatchedBy, bot.taskId)));
assert.equal(dispatched.length, 8);
const [loginTask] = dispatched.filter((row) => row.title === "修登录页");

// ── ② 来源显示 ───────────────────────────────────────────────────────────
{
  const detail = await call(`/api/tasks/${loginTask!.id}`, "GET");
  assert.equal(detail.status, 200, detail.text);
  const source = detail.body.dispatchedByBot as Record<string, unknown>;
  assert.equal(source.botId, bot.id);
  assert.equal(source.label, "Bot · 小助手", "自用模式不带主人名");
  assert.equal((await call("/api/tasks/t-a", "GET")).body.dispatchedByBot, undefined);

  const days = await call(`/api/bots/${bot.id}/dispatched`, "GET");
  assert.equal(days.status, 200, days.text);
  assert.equal(days.list.length, 1);
  assert.equal(days.list[0]!.day, today);
  assert.equal((days.list[0]!.tasks as unknown[]).length, 8, "按天列出它派过的任务");
  assert.equal((await call(`/api/bots/${bot.id}/dispatched?since=2000-01-01&until=2000-01-02`, "GET")).list.length, 0);
  assert.equal((await call(`/api/bots/${bot.id}/dispatched?since=yesterday`, "GET")).status, 400);
  assert.equal((await call(`/api/bots/${bot.id}/dispatched`, "GET", AS_BOT)).status, 404, "这是给主人的，不是给 Bot 回合的");
}

// ── ③ 回报：挂在系统通知的对账上；账本由库在事情落库时自己记 ───────────────
const wakes = () => db.select().from(scheduledMessages)
  .where(and(eq(scheduledMessages.taskId, bot.taskId), eq(scheduledMessages.origin, BOT_WAKE_ORIGIN)));
const items = () => db.select().from(botWakeItems).where(eq(botWakeItems.botId, bot.id));
const shown = async (row: { id: string; taskId: string; origin: string | null }, visible = new Set(["p-a"])) =>
  (await botWakeDeliveryText(row, visible))!;
const ledgerOf = async (taskId: string) => (await db.select().from(botLedger)
  .where(and(eq(botLedger.botId, bot.id), eq(botLedger.taskId, taskId)))).map((row) => row.kind);
const notices: string[] = [];
const notifier = new SystemNotifier((notice) => notices.push(`${notice.taskId}:${notice.kind}`));
await notifier.baseline();
const settle = (...ids: string[]) => notifier.reconcile(ids);
const asking = dispatched.find((row) => row.title === "跑一下测试")!;
const broken = dispatched.find((row) => row.title === "a")!;
let fresh: typeof scheduledMessages.$inferSelect;
let staleOccurrence = "";
const occurrenceIn = (line: string) => line.match(/questionOccurrence: (\S+)/)![1]!;
{
  // 不是 Bot 派的：系统通知照常，不叫 Bot。
  await db.insert(tasks).values({ id: "t-x", projectId: "p-a", title: "别人的", body: "", status: "failed", createdAt: at, updatedAt: at, endedAt: at } as never);
  await settle("t-x");
  assert.ok(notices.includes("t-x:failed"), notices.join());
  assert.equal((await wakes()).length, 0, "不是 Bot 派的不叫");

  // 完成了、预约的审查还没给结论：不说，但账在完成落库的那一笔里已经记上了。审查那一步落定了（这里撤掉预约），停到等验收上才说。
  await db.insert(freeWorkflowStates).values({ taskId: loginTask!.id, reviewArmed: true, updatedAt: at } as never);
  await db.update(tasks).set({ status: "done", doneSeq: 1, endedAt: at }).where(eq(tasks.id, loginTask!.id));
  assert.deepEqual(await ledgerOf(loginTask!.id), ["dispatched", "done"], "完成一落库就记账，不等叫醒");
  await settle(loginTask!.id);
  assert.equal((await wakes()).length, 0, "审查还没结论时不提醒验收");
  await db.update(freeWorkflowStates).set({ reviewArmed: false }).where(eq(freeWorkflowStates.taskId, loginTask!.id));
  await settle(loginTask!.id);
  const [wake] = await wakes();
  assert.ok(wake, "停到等验收上叫醒 Bot");
  assert.equal(wake.mode, "queued");
  assert.equal(wake.status, "pending");
  assert.equal(wake.text, BOT_WAKE_PLACEHOLDER, "消息正文里没有回报的内容");
  const text = await shown(wake);
  assert.match(text, /完成：「修登录页」（项目 alpha，任务 .*等你验收/);
  assert.match(text, /提醒他去验收/);
  assert.match(text, /不是用户说的话/, "标明缘由");
  await settle(loginTask!.id);
  assert.equal((await items()).length, 1, "同一件事不说第二遍");
  assert.deepEqual(await ledgerOf(loginTask!.id), ["dispatched", "done"], "账也不记第二遍");

  // 用户手快：完成之后对账之前就验收了。不叫 Bot，账照记。
  const quick = await dispatch({ projectId: "p-a", title: "快手", body: "改个错字。" });
  await db.update(tasks).set({ status: "done", doneSeq: 1, endedAt: at, stage: "accepted" }).where(eq(tasks.id, String(quick.body.id)));
  await settle(String(quick.body.id));
  assert.equal((await items()).length, 1, "已经验收了就不提醒");
  assert.deepEqual(await ledgerOf(String(quick.body.id)), ["dispatched", "done"]);

  // 几件同时回来（并发对账）：并进同一条。失败怎么落下来的都一样（这里直接落 failed，同起跑失败 / 重启收拾）。
  await db.update(tasks).set({ status: "paused", question: "用哪个端口？", questionOptions: JSON.stringify(["8080", "3000"]) }).where(eq(tasks.id, asking.id));
  await db.update(tasks).set({ status: "failed", endedAt: at }).where(eq(tasks.id, broken.id));
  await Promise.all([settle(asking.id), settle(broken.id)]);
  const merged = await wakes();
  assert.equal(merged.length, 1, "还没送出去的并成一条");
  const mergedText = await shown(merged[0]!);
  assert.match(mergedText, /完成：「修登录页」[\s\S]*(提问：「跑一下测试」[\s\S]*用哪个端口？（候选：8080 \/ 3000）|失败：「a」)[\s\S]*怎么处理/, mergedText);
  assert.match(mergedText, /失败：「a」/);
  const { failureVersionOf } = await import("../src/task-result-version.js");
  assert.match(mergedText, new RegExp(`失败：「a」.*重派时原样带上 expectedFailure: ${failureVersionOf(await taskRow(broken.id))}`), "失败写明重派要带的身份");
  assert.match(mergedText, /用哪个端口？（候选：8080 \/ 3000）/);

  // 审查者在旁路回合里提的问（任务原状态 done 放回去、问题挂着）也叫 Bot；正在送的那条不碰，另起一条。
  await db.update(scheduledMessages).set({ deliveringSince: at }).where(eq(scheduledMessages.id, merged[0]!.id));
  await db.update(tasks).set({ question: "审查者想确认：要不要兼容旧版浏览器？" }).where(eq(tasks.id, loginTask!.id));
  await settle(loginTask!.id);
  const after = await wakes();
  assert.equal(after.length, 2);
  fresh = after.find((row) => row.id !== merged[0]!.id)!;
  assert.match(await shown(fresh), /提问：「修登录页」[\s\S]*要不要兼容旧版浏览器/);
  assert.doesNotMatch(await shown(fresh), /失败：「a」/);
  await db.update(scheduledMessages).set({ deliveringSince: null }).where(eq(scheduledMessages.id, merged[0]!.id));
  assert.deepEqual(await ledgerOf(loginTask!.id), ["dispatched", "done", "question"]);
  assert.deepEqual(await ledgerOf(broken.id), ["dispatched", "failed"]);

  // 排队期间事情变了：审查者那一问被答掉、又问了新的。送的时候旧的那一问不送；「修登录页」也不再是等验收，那句提醒也不送。
  staleOccurrence = occurrenceIn((await items()).find((row) => row.taskId === loginTask!.id && row.kind === "question")!.line);
  await db.update(tasks).set({ question: "另一个问题：要不要今天上线？" }).where(eq(tasks.id, loginTask!.id));
  assert.doesNotMatch(await shown(fresh), /兼容旧版浏览器/, "旧的那一问过期了不送");
  assert.equal(await botWakeFate(fresh), "expired", "这条里只有作废了的：整条取消");
  assert.doesNotMatch(await shown(merged[0]!), /完成：「修登录页」/, "被提问遮住了，此刻不提醒验收");
  assert.ok((await items()).some((row) => row.messageId === merged[0]!.id && row.kind === "accept"), "没被领去送的只展开看看，不挪");
  assert.match(await shown(merged[0]!), /用哪个端口？/, "别的照送");

  // 暂停着的任务上派的审落下结论：也说（不要求任务停在等验收上），账记一笔「审查」。
  await db.update(tasks).set({ status: "paused", resumePrompt: "继续" }).where(eq(tasks.id, broken.id));
  await settle(broken.id);
  await db.insert(freeReviewRuns).values({
    id: "rv-1", taskId: broken.id, reviewerName: "审查者", agentType: "codex", checkMode: "review", status: "running", createdAt: at, updatedAt: at,
  } as never);
  await db.update(freeReviewRuns).set({ status: "failed", finishedAt: new Date().toISOString() }).where(eq(freeReviewRuns.id, "rv-1"));
  await settle(broken.id);
  assert.ok(notices.includes(`${broken.id}:review_failed`), notices.join());
  const reviewed = (await items()).filter((row) => row.taskId === broken.id && row.kind === "review_failed");
  assert.equal(reviewed.length, 1, "审查结论叫醒 Bot");
  assert.match(reviewed[0]!.line, /审查结论：「a」.*审查没能给出结论/);
  assert.deepEqual(await ledgerOf(broken.id), ["dispatched", "failed", "reviewed"]);
  await settle(broken.id);
  assert.equal((await items()).filter((row) => row.taskId === broken.id && row.kind === "review_failed").length, 1, "同一个结论不说第二遍");

  // 收回可见项目：之后的事不叫；账照记，但读不到（⑤）；排着的那几件送的时候也不送（全看不见就取消）；
  // 托盘的读接口一个字的项目内容都读不到。
  // （这一段里那条回报标成正在送：上面对账催的那一把扫描是异步的，别让它趁看不见时把这条取消掉，下面还要用它。）
  await db.update(scheduledMessages).set({ deliveringSince: at }).where(eq(scheduledMessages.id, merged[0]!.id));
  await call(`/api/bots/${bot.id}`, "PATCH", {}, { visibleProjectIds: [] });
  const beforeHide = (await items()).length;
  await db.update(tasks).set({ question: "PRIVATE 新问题" }).where(eq(tasks.id, broken.id));
  await settle(broken.id);
  assert.equal((await items()).length, beforeHide, "看不见的项目上的新提问不进对话");
  const tray = await call(`/api/tasks/${bot.taskId}/scheduled-messages`, "GET", AS_BOT);
  assert.equal(tray.status, 200, tray.text);
  assert.ok(tray.list.length >= 1 && tray.list.every((row) => row.text === BOT_WAKE_PLACEHOLDER), tray.text);
  assert.doesNotMatch(await shown(merged[0]!, new Set()), /修登录页|跑一下测试|「a」/, "按这一轮的可见项目展开：一件都不剩");
  await db.update(tasks).set({ status: "done", activeTurnToken: null }).where(eq(tasks.id, bot.taskId));
  const hidden = await deliveryVerdictOf(merged[0]!, await taskRow(bot.taskId), new Date());
  assert.equal(hidden.verdict.action, "cancel", "排着的回报，项目都看不见了就不送");
  assert.equal((await call("/api/bot-turn/ledger", "GET", AS_BOT)).status, 403, "对话不在回合里");
  await call(`/api/bots/${bot.id}`, "PATCH", {}, { visibleProjectIds: ["p-a"] });
  await db.update(scheduledMessages).set({ deliveringSince: null }).where(eq(scheduledMessages.id, merged[0]!.id));
  const idle = await taskRow(bot.taskId);
  assert.equal((await deliveryVerdictOf(merged[0]!, idle, new Date())).verdict.action, "deliver");
  // 对话回到回合里：下面再对账时唤醒只排着，不真送。
  await db.update(tasks).set({ status: "running", activeTurnToken: TOKEN }).where(eq(tasks.id, bot.taskId));
  await db.update(tasks).set({ status: "paused", question: null }).where(eq(tasks.id, broken.id));

  // 早先写法留下的回报（原文在正文里、没有逐件的行）：不送、不往里加，开机把正文换成占位并作废。
  const legacy = { ...pendingMessageRow({ taskId: bot.taskId, text: "PRIVATE_LEGACY 原文", origin: BOT_WAKE_ORIGIN, mode: "queued" }), createdAt: "2000-01-01T00:00:00.000Z" };
  await db.insert(scheduledMessages).values(legacy);
  assert.equal((await deliveryVerdictOf(legacy, idle, new Date())).verdict.action, "cancel", "拼不出只含看得见项目的正文就不送");
  await db.update(tasks).set({ question: "又一个问题" }).where(eq(tasks.id, broken.id));
  await settle(broken.id);
  assert.ok((await items()).every((row) => row.messageId !== legacy.id), "不往旧消息里加");
  await db.update(tasks).set({ question: null }).where(eq(tasks.id, broken.id));
  await ensureBotsSchema(dbClient);
  const migrated = (await db.select().from(scheduledMessages).where(eq(scheduledMessages.id, legacy.id)))[0]!;
  assert.equal(migrated.status, "canceled");
  assert.equal(migrated.text, BOT_WAKE_PLACEHOLDER);
  assert.equal((await db.select().from(scheduledMessages).where(eq(scheduledMessages.id, merged[0]!.id)))[0]!.status, "pending", "新写法的照旧");

  // 用户的话排在系统唤醒前面（哪怕晚到）；别的任务照旧按时间。
  const user = pendingMessageRow({ taskId: bot.taskId, text: "顺便看下日志", sendAt: new Date(Date.now() + 60_000) });
  assert.deepEqual([fresh, user].sort(pendingMessageOrder).map((row) => row.id), [user.id, fresh.id]);
  const other = [{ ...fresh, taskId: "t-a" }, { ...user, taskId: "t-a" }].sort(pendingMessageOrder);
  assert.deepEqual(other.map((row) => row.id), [fresh.id, user.id]);
  assert.equal(botAutoWake({ mode: "queued", origin: BOT_WAKE_ORIGIN }), true);
  assert.equal(botAutoWake({ mode: "queued", origin: null }), false);

  // 暂停时唤醒等着（恢复后照送），用户的话照常。
  await db.update(tasks).set({ status: "done", activeTurnToken: null }).where(eq(tasks.id, bot.taskId));
  await call(`/api/bots/${bot.id}`, "PATCH", {}, { paused: true });
  const conversation = await taskRow(bot.taskId);
  const pausedWake = await deliveryVerdictOf(merged[0]!, conversation, new Date());
  assert.equal(pausedWake.verdict.action, "wait");
  assert.equal(pausedWake.facts.botPaused, true);
  assert.equal((await deliveryVerdictOf(user, conversation, new Date())).verdict.action, "deliver");
  await call(`/api/bots/${bot.id}`, "PATCH", {}, { paused: false });
  await db.update(tasks).set({ status: "running", activeTurnToken: TOKEN }).where(eq(tasks.id, bot.taskId));
  // 已完成的任务上续聊：完成的回报还是那一回，只是此刻不该提醒 —— 暂缓，不取消；续聊放回原来的完成，它照送。
  const followed = String((await dispatch({ projectId: "p-a", title: "续聊", body: "改个按钮。" })).body.id);
  const busy = (await wakes()).filter((row) => row.status === "pending").map((row) => row.id);
  await db.update(scheduledMessages).set({ deliveringSince: at }).where(inArray(scheduledMessages.id, busy));
  await db.update(tasks).set({ status: "done", doneSeq: 1, endedAt: at }).where(eq(tasks.id, followed));
  await settle(followed);
  await db.update(scheduledMessages).set({ deliveringSince: null }).where(inArray(scheduledMessages.id, busy));
  const doneItem = (await items()).find((row) => row.taskId === followed)!;
  const own = (await wakes()).find((row) => row.id === doneItem.messageId)!;
  assert.ok(own && !busy.includes(own.id), "单独一条");
  await db.update(tasks).set({ status: "running", followUpFrom: "done" }).where(eq(tasks.id, followed));
  assert.equal(await botWakeFate(own), "defer");
  await db.update(tasks).set({ status: "done", activeTurnToken: null }).where(eq(tasks.id, bot.taskId));
  const deferred = await deliveryVerdictOf(own, await taskRow(bot.taskId), new Date());
  assert.equal(deferred.verdict.action, "wait", `续聊期间等着，不取消：${JSON.stringify(deferred.verdict)}`);
  assert.equal(deferred.facts.botWakeDeferred, true);
  await db.update(tasks).set({ status: "running", activeTurnToken: TOKEN }).where(eq(tasks.id, bot.taskId));
  await settle(followed);
  await db.update(tasks).set({ status: "done", followUpFrom: null }).where(eq(tasks.id, followed));
  await settle(followed);
  assert.equal((await items()).filter((row) => row.taskId === followed).length, 1, "同一件不重排");
  assert.equal(await botWakeFate(own), "deliver", "放回原来的完成：照送");
  assert.match(await shown(own), /完成：「续聊」/);
  const botRow = (await botById(bot.id))!;
  assert.equal(await db.transaction((tx) => owedBotWake(tx, { bot: botRow, retried: 0 }, doneItem.identity)), bot.taskId, "对账见到它又该说：催一把");
  // 一批里有可送的照送；暂缓的挪到下一条还没送的回报上，不跟着这一条 sent 掉。
  await db.update(tasks).set({ status: "running", followUpFrom: "done" }).where(eq(tasks.id, followed));
  const askItem = (await items()).find((row) => row.taskId === asking.id && row.kind === "question")!;
  await db.update(botWakeItems).set({ messageId: own.id }).where(eq(botWakeItems.id, askItem.id));
  await db.update(scheduledMessages).set({ deliveringSince: at }).where(eq(scheduledMessages.id, own.id));
  const batch = await shown(own);
  assert.match(batch, /用哪个端口？/);
  assert.doesNotMatch(batch, /完成：「续聊」/);
  const carried = (await items()).find((row) => row.id === doneItem.id)!;
  assert.notEqual(carried.messageId, own.id, "暂缓的挪走了");
  assert.equal((await wakes()).find((row) => row.id === carried.messageId)!.status, "pending");
  await db.update(scheduledMessages).set({ deliveringSince: null }).where(eq(scheduledMessages.id, own.id));
  await db.update(botWakeItems).set({ messageId: askItem.messageId }).where(eq(botWakeItems.id, askItem.id));
  // 真处理掉了（验收）才作废。
  await db.update(tasks).set({ status: "done", followUpFrom: null, stage: "accepted" }).where(eq(tasks.id, followed));
  assert.equal((await wakes()).some((row) => row.id === carried.messageId && row.status === "pending"), true);
  assert.equal((await db.select().from(botWakeItems).where(eq(botWakeItems.messageId, own.id))).length, 0);
  assert.doesNotMatch(await shown((await wakes()).find((row) => row.id === carried.messageId)!), /完成：「续聊」/, "验收了就作废");

  // 失败任务上续聊、再停掉放回原来那次失败：失败的身份不随续聊变（结束时刻刷新了也不变），回报暂缓、放回后照送，
  // 不重排、账不记第二遍；真重跑掉才作废，再失败是新的一次。
  const sick = String((await dispatch({ projectId: "p-a", title: "失败续聊", body: "修个脚本。" })).body.id);
  const T1 = "2026-02-01T00:00:01.000Z";
  const openNow = (await wakes()).filter((row) => row.status === "pending").map((row) => row.id);
  await db.update(scheduledMessages).set({ deliveringSince: at }).where(inArray(scheduledMessages.id, openNow));
  await db.update(tasks).set({ status: "failed", endedAt: T1 }).where(eq(tasks.id, sick));
  await settle(sick);
  await db.update(scheduledMessages).set({ deliveringSince: null }).where(inArray(scheduledMessages.id, openNow));
  const failItem = (await items()).find((row) => row.taskId === sick)!;
  assert.equal(failItem.identity, `turn:failed:f:${T1}`);
  const failWake = (await wakes()).find((row) => row.id === failItem.messageId)!;
  await db.update(tasks).set({ status: "running", followUpFrom: "failed", endedAt: null }).where(eq(tasks.id, sick));
  assert.equal((await taskRow(sick)).failedAt, T1, "续聊开跑不换失败的身份");
  assert.equal(await botWakeFate(failWake), "defer", "续聊期间暂缓");
  await db.update(tasks).set({ status: "done", activeTurnToken: null }).where(eq(tasks.id, bot.taskId));
  assert.equal((await deliveryVerdictOf(failWake, await taskRow(bot.taskId), new Date())).verdict.action, "wait", "不取消");
  await db.update(tasks).set({ status: "running", activeTurnToken: TOKEN }).where(eq(tasks.id, bot.taskId));
  await settle(sick);
  // 停掉续聊：放回 failed，结束时刻是新的。
  await db.update(tasks).set({ status: "failed", followUpFrom: null, endedAt: "2026-02-01T00:00:09.000Z" }).where(eq(tasks.id, sick));
  assert.equal((await taskRow(sick)).failedAt, T1, "放回的还是原来那次失败");
  await settle(sick);
  assert.equal((await items()).filter((row) => row.taskId === sick).length, 1, "不重排");
  assert.equal(await botWakeFate(failWake), "deliver", "放回原来的失败：照送");
  assert.match(await shown(failWake), new RegExp(`失败：「失败续聊」.*expectedFailure: ${T1}`));
  assert.deepEqual(await ledgerOf(sick), ["dispatched", "failed"], "账不记第二遍");
  // 真重跑：原来那次失败作废；再失败是新的一次（新身份、新回报、新的一笔账）。
  await db.update(tasks).set({ status: "running", endedAt: null }).where(eq(tasks.id, sick));
  assert.equal((await taskRow(sick)).failedAt, null, "重跑掉了");
  assert.equal(await botWakeFate(failWake), "expired");
  const T3 = "2026-02-01T00:00:20.000Z";
  await db.update(tasks).set({ status: "failed", endedAt: T3 }).where(eq(tasks.id, sick));
  await settle(sick);
  assert.ok((await items()).some((row) => row.taskId === sick && row.identity === `turn:failed:f:${T3}`), "新的一次失败照报");
  assert.deepEqual(await ledgerOf(sick), ["dispatched", "failed", "failed"]);
  // 用户重试（真走 /run → 续跑），倒在写 running 之前的启动检查上（这里是执行器配置不合法）：也是新的一次失败 ——
  // 新身份、新回报、新的一笔账；Bot 凭上一次失败的重派被判过期，不再起。
  await db.insert(sessions).values({ id: "s-sick", taskId: sick, role: "single", agentType: "claude", executor: "claude", startedAt: at, endedAt: at, cliSessionId: "cli-sick" } as never);
  await db.update(tasks).set({ model: "haiku", reasoningEffort: "high" }).where(eq(tasks.id, sick));
  await db.update(taskPrerequisiteLaunches).set({ launchedAt: at }).where(eq(taskPrerequisiteLaunches.taskId, sick));
  const retried = await call(`/api/tasks/${sick}/run`, "POST", {}, {});
  assert.equal(retried.status, 409, `启动检查没过：${retried.text}`);
  const afterRetry = await taskRow(sick);
  assert.equal(afterRetry.status, "failed");
  assert.ok(afterRetry.failedAt && afterRetry.failedAt !== T3, `新的一次失败：${afterRetry.failedAt}`);
  await settle(sick);
  assert.ok((await items()).some((row) => row.taskId === sick && row.identity === `turn:failed:f:${afterRetry.failedAt}`), "启动检查没过也照报");
  assert.deepEqual(await ledgerOf(sick), ["dispatched", "failed", "failed", "failed"]);
  const oldRetry = await call(`/api/tasks/${sick}/run`, "POST", AS_BOT, { expectedFailure: T3 });
  assert.equal(oldRetry.status, 409, oldRetry.text);
  assert.equal(oldRetry.body.error, BOT_RETRY_STALE);
  assert.equal((await taskRow(sick)).directionEpoch, afterRetry.directionEpoch, "旧的重派没再起一次");
}

// ── ④ 写闸 ───────────────────────────────────────────────────────────────
{
  for (const [path, body] of [
    [`/api/tasks/${loginTask!.id}/accept`, {}],
    [`/api/tasks/${loginTask!.id}/stop`, {}],
    [`/api/tasks/${loginTask!.id}/reply`, { text: "改一下" }],
    ["/api/tasks/t-a/answer", { answer: "x" }],
    ["/api/tasks/t-a/run", {}],
  ] as const) {
    const reply = await call(path, "POST", AS_BOT, body);
    assert.equal(reply.status, 403, `${path}：${reply.text}`);
    assert.equal(reply.body.error, BOT_READ_ONLY);
  }
  assert.equal((await call(`/api/tasks/${loginTask!.id}`, "PATCH", AS_BOT, { title: "x" })).status, 403);

  // 重派：只认失败了的；被按住时接口没成功，「重派过」撤掉，还能再派一次；派过一次就不能再派。
  const failing = dispatched.find((row) => row.title === "c")!;
  const F1 = "2026-01-01T00:00:01.000Z";
  const F2 = "2026-01-01T00:00:02.000Z";
  const notFailed = await call(`/api/tasks/${failing.id}/run`, "POST", AS_BOT, { expectedFailure: F1 });
  assert.equal(notFailed.status, 409, notFailed.text);
  assert.equal(notFailed.body.error, BOT_RETRY_FAILED_ONLY);
  await db.update(tasks).set({ status: "failed", endedAt: F1 }).where(eq(tasks.id, failing.id));
  const bareRun = await call(`/api/tasks/${failing.id}/run`, "POST", AS_BOT, {});
  assert.equal(bareRun.status, 409, bareRun.text);
  assert.equal(bareRun.body.error, BOT_RETRY_NEEDS_FAILURE, "重派要带失败身份");
  // 用户先重跑、又因为别的事失败了一次：凭上一次失败的重派起不了，也不占「重派过」。
  await db.update(tasks).set({ status: "running", endedAt: null }).where(eq(tasks.id, failing.id));
  await db.update(tasks).set({ status: "failed", endedAt: F2 }).where(eq(tasks.id, failing.id));
  const staleRun = await call(`/api/tasks/${failing.id}/run`, "POST", AS_BOT, { expectedFailure: F1 });
  assert.equal(staleRun.status, 409, staleRun.text);
  assert.equal(staleRun.body.error, BOT_RETRY_STALE);
  assert.equal((await ledgerKinds()).includes("retried"), false, "旧失败的重派不占次数");
  // /run 占住回合之后再核一遍（Bot 那一道之后才换的那一次也挡得住）：不是那一次失败就还掉回合、不起。
  await db.update(taskPrerequisiteLaunches).set({ launchedAt: at }).where(eq(taskPrerequisiteLaunches.taskId, failing.id)); // 失败过 = 开过工
  const routeStale = await call(`/api/tasks/${failing.id}/run`, "POST", {}, { expectedFailure: F1 });
  assert.equal(routeStale.status, 409, routeStale.text);
  assert.equal(routeStale.body.stale, true);
  assert.equal(runs.isTurnClaimed(failing.id), false, "占的回合还掉了");
  assert.equal((await taskRow(failing.id)).status, "failed");
  const RUN_RETRY = { ...AS_BOT, "x-navi-request-id": "bot-run-0001" };
  const held = await call(`/api/tasks/${failing.id}/run`, "POST", RUN_RETRY, { expectedFailure: F2 });
  assert.notEqual(held.status, 202, `被按住时不起：${held.text}`);
  assert.equal((await ledgerKinds()).includes("retried"), false, "没成功就不算重派过");
  // 同一次调用重试：回放上一次的答复，不按此刻的状态重判、不再占「重派过」（这里任务已经不是失败了）。
  await db.update(tasks).set({ status: "queued" }).where(eq(tasks.id, failing.id));
  const replayedRun = await call(`/api/tasks/${failing.id}/run`, "POST", RUN_RETRY, { expectedFailure: F2 });
  assert.equal(replayedRun.status, held.status, replayedRun.text);
  assert.equal(replayedRun.text, held.text, "回放的是上一次的答复");
  assert.equal((await ledgerKinds()).includes("retried"), false);
  await db.update(tasks).set({ status: "failed" }).where(eq(tasks.id, failing.id));
  const reserved = await reserveRetry({ botId: bot.id, taskId: failing.id, projectId: "p-a", summary: "重派" });
  assert.ok(reserved);
  assert.equal(await reserveRetry({ botId: bot.id, taskId: failing.id, projectId: "p-a", summary: "重派" }), null, "同一条只占得到一次");
  const twice = await call(`/api/tasks/${failing.id}/run`, "POST", AS_BOT, { expectedFailure: F2 });
  assert.equal(twice.status, 409);
  assert.equal(twice.body.error, BOT_RETRY_ONCE);
  // 失败的回报里写明已经重派过；存量多条时只往最早那一条里加。
  await settle(failing.id);
  const withC = (await items()).filter((row) => row.taskId === failing.id);
  assert.equal(withC.length, 1, "只加进一条");
  assert.match(withC[0]!.line, /失败：「c」.*已经重派过一次，不能再重派/);
  const open = (await wakes()).filter((row) => row.status === "pending" && !row.deliveringSince).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  assert.equal(withC[0]!.messageId, open[0]!.id, "加进最早那一条");

  // 答自己派的任务的提问：照常走 /answer，必须带上回报里那一问的身份；成功了在认领那一笔里记「答复」（答了什么排在前面）。
  const occurrence = occurrenceIn((await items()).find((row) => row.taskId === asking.id && row.kind === "question")!.line);
  const bare = await call(`/api/tasks/${asking.id}/answer`, "POST", AS_BOT, { answer: "8080" });
  assert.equal(bare.status, 409, bare.text);
  assert.equal(bare.body.error, BOT_ANSWER_NEEDS_OCCURRENCE);
  const stale = await call(`/api/tasks/${loginTask!.id}/answer`, "POST", AS_BOT, { answer: "兼容", questionOccurrence: staleOccurrence });
  assert.equal(stale.status, 409, `旧的那一问答不到新问题上：${stale.text}`);
  assert.equal((await taskRow(loginTask!.id)).question, "另一个问题：要不要今天上线？");
  // 同一次调用（同一个请求号）连接断了重试：回放上一次的答复，账不记第二遍。
  const RETRY = { ...AS_BOT, "x-navi-request-id": "bot-answer-0001" };
  const answered = await call(`/api/tasks/${asking.id}/answer`, "POST", RETRY, { answer: "8080", questionOccurrence: occurrence });
  assert.equal(answered.status, 200, answered.text);
  const replayed = await call(`/api/tasks/${asking.id}/answer`, "POST", RETRY, { answer: "8080", questionOccurrence: occurrence });
  assert.equal(replayed.status, 200, replayed.text);
  assert.deepEqual(replayed.body.record, answered.body.record, "回放的是同一份答复");
  const answerEntries = await db.select().from(botLedger).where(and(eq(botLedger.botId, bot.id), eq(botLedger.kind, "answered")));
  assert.equal(answerEntries.length, 1, "代答记一笔，回放不记第二遍");
  assert.match(answerEntries[0]!.summary, /^答复「跑一下测试」：8080（问题：用哪个端口？）$/);
  const again = await call(`/api/tasks/${asking.id}/answer`, "POST", AS_BOT, { answer: "3000", questionOccurrence: occurrence });
  assert.equal(again.status, 409, "问题已经答过");
  assert.equal((await db.select().from(botLedger).where(eq(botLedger.kind, "answered"))).length, 1, "没成功的不记");
  await db.update(tasks).set({ question: null }).where(eq(tasks.id, loginTask!.id));
}

// ── ⑤ 账本 ───────────────────────────────────────────────────────────────
{
  // Bot 的定时消息写成 sent 的那一笔里记（哪个投递入口送的都一样；定时行不在了按正文记）；排队的用户消息不算；
  // 重复 markSent 不记第二遍。定时本身的建、触发、摘要取指令见 test-bot-schedule.ts。
  const timed = {
    ...pendingMessageRow({ taskId: bot.taskId, text: "每天 9 点看一眼 CI", mode: "timed", sendAt: new Date(), origin: botScheduleOrigin("s-gone", 0) }),
    deliveringSince: at,
  };
  const queued = { ...pendingMessageRow({ taskId: bot.taskId, text: "用户的话", mode: "queued" }), deliveringSince: at };
  await db.insert(scheduledMessages).values([timed, queued]);
  await markSent([timed, queued]);
  await markSent(timed);
  const ran = (await db.select().from(botLedger).where(and(eq(botLedger.botId, bot.id), eq(botLedger.kind, "schedule_ran"))));
  assert.equal(ran.length, 1, JSON.stringify(ran));
  assert.equal(ran[0]!.summary, "定时：每天 9 点看一眼 CI");

  // 多题提问只改了第二题或候选：也是新的一问。
  const multi = dispatched.find((row) => row.title === "e")!;
  await setTaskQuestion({ taskId: multi.id, question: "部署到哪？", options: ["A"], items: [{ question: "部署到哪？", options: ["A"] }, { question: "第二题" }] });
  await setTaskQuestion({ taskId: multi.id, question: "部署到哪？", options: ["A"], items: [{ question: "部署到哪？", options: ["A"] }, { question: "新的第二题" }] });
  await setTaskQuestion({ taskId: multi.id, question: "部署到哪？", options: ["B"], items: [{ question: "部署到哪？", options: ["B"] }, { question: "新的第二题" }] });
  await setTaskQuestion({ taskId: multi.id, question: "部署到哪？", options: ["B"], items: [{ question: "部署到哪？", options: ["B"] }, { question: "新的第二题" }] });
  assert.deepEqual(await ledgerOf(multi.id), ["dispatched", "question", "question", "question"], "内容没变的那一次不记");
  const own = await call(`/api/bot-turn/ledger?day=${today}`, "GET", AS_BOT);
  assert.equal(own.status, 200, own.text);
  const kinds = own.list.map((row) => row.kind);
  for (const kind of ["dispatched", "done", "failed", "question", "reviewed", "answered", "retried", "schedule_ran"]) assert.ok(kinds.includes(kind), `账本里有 ${kind}：${kinds}`);
  assert.equal(kinds.filter((kind) => kind === "schedule_ran").length, 1, "只有定时那条算定时运行");
  assert.ok(own.list.every((row) => row.day === today && row.botId === bot.id));
  assert.deepEqual((await call(`/api/bot-turn/ledger`, "GET", AS_BOT)).list.length, own.list.length, "不给日期就是今天");
  assert.equal((await call(`/api/bot-turn/ledger?day=2000-01-01`, "GET", AS_BOT)).list.length, 0);
  assert.equal((await call(`/api/bot-turn/ledger?day=1-1`, "GET", AS_BOT)).status, 400);
  assert.equal((await call(`/api/bot-turn/ledger`, "GET")).status, 403, "账号本人查走 /bots/:id/ledger");
  const owner = await call(`/api/bots/${bot.id}/ledger?since=${today}&until=${today}`, "GET");
  assert.equal(owner.list.length, own.list.length, owner.text);
  // 收回可见项目：那个项目上的几笔 Bot 和账号本人都读不到了（定时运行不挂项目，照给）。
  await call(`/api/bots/${bot.id}`, "PATCH", {}, { visibleProjectIds: [] });
  const narrowed = await call(`/api/bot-turn/ledger`, "GET", AS_BOT);
  assert.deepEqual(narrowed.list.map((row) => row.kind), ["schedule_ran"], narrowed.text);
  await call(`/api/bots/${bot.id}`, "PATCH", {}, { visibleProjectIds: ["p-a"] });
  // 记账不靠模型：Bot 没有任何写账本的入口。
  assert.equal((await call(`/api/bot-turn/ledger`, "POST", AS_BOT, { kind: "done" })).status, 404);

  // 先暂停再让对话空下来：上面代答续起的那条任务起不来（测试不起执行器）、结算回来又会叫醒 Bot，暂停按住它。
  await call(`/api/bots/${bot.id}`, "PATCH", {}, { paused: true });
  await new Promise((resolve) => setTimeout(resolve, 300));
  await db.update(tasks).set({ status: "done", activeTurnToken: null }).where(eq(tasks.id, bot.taskId));
  const removed = await call(`/api/bots/${bot.id}`, "DELETE");
  assert.equal(removed.status, 200, removed.text);
  assert.equal((await db.select().from(botLedger).where(eq(botLedger.botId, bot.id))).length, 0, "删 Bot 账本一起删");
  assert.equal((await db.select().from(botWakeItems).where(eq(botWakeItems.botId, bot.id))).length, 0, "回报条目一起删");
  assert.equal((await taskRow(loginTask!.id)).dispatchedBy, bot.taskId, "派过的任务保留");
  // Bot 删了，来源还在（删时留下的名字和头像），带 deleted，界面据此灰显、不再进得去。
  const gone = (await call(`/api/tasks/${loginTask!.id}`, "GET")).body.dispatchedByBot as Record<string, unknown>;
  assert.equal(gone?.deleted, true, JSON.stringify(gone));
  assert.equal(gone.botId, bot.id);
  assert.equal(gone.name, bot.name);
  assert.equal((await call("/api/tasks/t-a", "GET")).body.dispatchedByBot, undefined, "不是 Bot 派的照旧没有");
}

// ── ①b 审查：用户对 Bot 说「以后不用审」，它能照办（另开一个 Bot，不动上面那个的计数） ─────────────
{
  const second = await call("/api/bots", "POST", {}, { name: "审查口径", executor: { agentType: "claude" }, visibleProjectIds: ["p-a"] });
  assert.equal(second.status, 201, second.text);
  const reviewBot = second.body as { id: string; taskId: string };
  await db.update(tasks).set({ dispatchHoldAt: at, status: "running", activeTurnToken: "turn-r" }).where(eq(tasks.id, reviewBot.taskId));
  await noteBotInputTarget((await botById(reviewBot.id))!, "dir-r", null);
  const asReviewBot = { "x-navi-source-task-id": reviewBot.taskId, "x-navi-turn-token": "turn-r" };
  const send = (body: Record<string, unknown>) =>
    call("/api/bot-turn/dispatch", "POST", asReviewBot, { projectId: "p-a", title: "改文案", body: "改个错字。", directionToken: "dir-r", ...body });
  await db.insert(reviewerProfiles).values([
    { id: "rv-default", name: "常审", agentType: "codex", isDefault: true, createdAt: at, updatedAt: at },
    { id: "rv-strict", name: "严审", agentType: "claude", createdAt: at, updatedAt: at },
  ]);
  const reservation = async (reply: Reply) => {
    assert.equal(reply.status, 201, reply.text);
    const [state] = await db.select().from(freeWorkflowStates).where(eq(freeWorkflowStates.taskId, String(reply.body.id)));
    return state?.reviewArmed ? state.selectedReviewerId : null;
  };
  assert.equal(await reservation(await send({})), "rv-default", "不说就带默认审查者的预约");
  assert.equal(await reservation(await send({ review: "none" })), null, "说了不审就不带预约");
  assert.equal(await reservation(await send({ review: { reviewer: "严审" } })), "rv-strict", "指定一位按名字认");
  const before = (await db.select().from(tasks).where(eq(tasks.dispatchedBy, reviewBot.taskId))).length;
  assert.equal((await send({ review: { reviewer: "没这个人" } })).status, 400, "指错了审查者退回去");
  assert.equal((await send({ review: "maybe" })).status, 400, "读不懂的写法退回去");
  assert.equal((await db.select().from(tasks).where(eq(tasks.dispatchedBy, reviewBot.taskId))).length, before, "退回的都没建出任务");
  await db.update(tasks).set({ status: "done", activeTurnToken: null }).where(eq(tasks.id, reviewBot.taskId));
}

console.log("bot dispatch ok");
await new Promise((resolve) => setTimeout(resolve, 200));
await releaseTmpDb();
rmSync(stage, { recursive: true, force: true });
process.exit(0);
