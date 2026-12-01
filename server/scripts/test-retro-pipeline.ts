// 工作回顾的整条流水线（真库、假模型，不起任何智能体）：
//  · 任务空闲约两分钟才整理；例行回合直接记 skipped、不送模型；
//  · 第一次归出一件新事，后面接着做的归回同一件；审查结论跟着同一批送；
//  · 模型输出不合格：重试一次（把原因喂回去），还不合格就记 failed 放弃；执行器起不来：退避、不记账；
//  · 每日收口：过了零点第一次空闲跑一遍、合并重复、挑决策；同一天不重跑，停机错过的日子开机补上；
//  · 补历史：从新到旧、隔一阵一批，补过的不再补；
//  · 接口：取事 / 取决策 / 状态 / 先处理掉 / 重新整理某一天；截断时按最后一次动静留最近的。
//
// 跑：npx tsx server/scripts/test-retro-pipeline.ts
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { requireTmpDb } from "./tmp-db.js";

requireTmpDb("retro-pipeline");

const [{ db, ensureSchema }, schema, worker, { mountRetroRoutes }, context, { bus }, { Hono }, { localDay }] = await Promise.all([
  import("../src/db/index.js"),
  import("../src/db/schema.js"),
  import("../src/retro/worker.js"),
  import("../src/retro/routes.js"),
  import("../src/auth/context.js"),
  import("../src/bus.js"),
  import("hono"),
  import("@navi/shared/retro"),
]);
const { RETRO_TIMING, configureRetro, retroStep, retroStatus, retroSettled } = worker;
await ensureSchema();

// ── 假模型：按顺序吐预先排好的回复，记下每次收到的提示词 ─────────────────────
type Reply = string | Error | ((prompt: string) => string);
const replies: Reply[] = [];
const prompts: string[] = [];
configureRetro({
  model: async (prompt) => {
    prompts.push(prompt);
    const next = replies.shift();
    if (next === undefined) throw new Error(`没排回复却被调了一次：${prompt.slice(0, 80)}`);
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next(prompt) : next;
  },
});
const reply = (...items: Reply[]) => replies.push(...items);
let clockMs = 0;
configureRetro({ now: () => clockMs });
const local = (d: number, h: number, m: number, s = 0) => new Date(2026, 10, d, h, m, s);
const setClock = (d: number, h: number, m: number) => { clockMs = local(d, h, m).getTime(); };
const iso = (d: number, h: number, m: number, s = 0) => local(d, h, m, s).toISOString();
const D20 = localDay(local(20, 12, 0));
const D21 = localDay(local(21, 12, 0));

const events: string[] = [];
bus.subscribe((ev) => { if (ev.type.startsWith("retro.")) events.push(ev.type); });

const api = new Hono();
api.use("*", async (c, next) => { context.setActor(c, context.SINGLE_ACTOR); await next(); });
mountRetroRoutes(api);
const call = async (path: string, init?: RequestInit) => {
  const res = await api.request(`http://x${path}`, init);
  return { status: res.status, body: await res.json() as any };
};
const post = (path: string, body: unknown) => call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

// ── 夹具：项目、任务、会话、回合、正文 ───────────────────────────────────────
const { projects, tasks, sessions, sessionTurns, retroUnits, retroEvents, retroEventDays, retroDecisions, retroDays, retroMeta, freeReviewRuns, freeReviewRounds } = schema;
const RUNS = process.env.NAVI_RUNS_DIR!;
await db.insert(projects).values({ id: "p1", name: "演示项目", repoPath: "/tmp/none", createdAt: iso(1, 0, 0) });
for (const [taskId, title] of [["tA", "做登录页"], ["tB", "整理登录文案"], ["tH", "老任务"]] as const) {
  await db.insert(tasks).values({ id: taskId, projectId: "p1", title, body: "", status: "done", mode: "single", createdAt: iso(1, 0, 0), updatedAt: iso(1, 0, 0) });
}
const transcripts = new Map<string, string>();
let seq = 0;
const RS = "\x1e";
const line = (obj: object) => `${RS}${JSON.stringify(obj)}\n`;
async function addTurn(taskId: string, sessionId: string, start: string, end: string, user: string, agent: string, legacy = false): Promise<void> {
  if (!transcripts.has(sessionId)) {
    transcripts.set(sessionId, "");
    await db.insert(sessions).values({ id: sessionId, taskId, role: "single", agentType: "claude", executor: "claude", startedAt: start });
  }
  const md = legacy
    ? `${line({ t: "user", text: user, at: start })}${agent}\n${line({ t: "agentEnd", at: end })}`
    : `${line({ t: "user", text: user, at: start, seq: ++seq, turnStartedAt: start })}${line({ t: "agent", at: start, seq: ++seq, turnStartedAt: start })}${agent}\n${line({ t: "agentEnd", at: end, seq: ++seq, turnStartedAt: start })}`;
  transcripts.set(sessionId, transcripts.get(sessionId)! + md);
  mkdirSync(join(RUNS, taskId), { recursive: true });
  writeFileSync(join(RUNS, taskId, `${sessionId}.md`), transcripts.get(sessionId)!);
  await db.insert(sessionTurns).values({ id: `${sessionId}-${start}`, sessionId, taskId, cwd: null, startedAt: start, endedAt: end, outcome: "completed" });
}
const long = (text: string) => `${text}。${"细节说明，".repeat(80)}`;
const ledger = async () => Object.fromEntries((await db.select().from(retroUnits)).map((u) => [u.key, u.status]));
const stepJson = (items: object[], decisions: object[] = []) => JSON.stringify({ skip: false, items, decisions });
const item = (event: string, day: string, extra: object = {}) => ({
  event, day, gist: "这天的进展", open: null, state: "moving", summary: "来龙去脉。",
  steps: [{ time: "10:00", who: "you", text: "提了要求" }, { time: "10:04", who: "agent", text: "做了一版" }], ...extra,
});

// 上线前的历史：老任务两天各一回合；tB 那条老格式会话早上一回合。
await addTurn("tH", "sH", iso(18, 14, 0), iso(18, 14, 30), "把备份脚本改成每天跑", long("备份脚本改好了"));
await addTurn("tH", "sH", iso(19, 15, 0), iso(19, 15, 20), "备份失败了查一下", long("查明是磁盘满了"));
await addTurn("tB", "sB", iso(20, 8, 0), iso(20, 8, 5), "早上那句：文案先别动", long("好的，文案先不动"), true);

// 本功能 11-20 09:00 上线：之前的都算历史。补历史先关掉，最后单独验。
setClock(20, 9, 0);
RETRO_TIMING.backfillGapMs = Number.POSITIVE_INFINITY;
assert.equal((await retroStatus(null)).backlog, 3, "上线前的三个回合都算历史");

// ── 1. 等任务空闲；例行回合不送模型；归出一件新事 ─────────────────────────────
await addTurn("tA", "sA", iso(20, 10, 0), iso(20, 10, 5), "做个登录页，要支持扫码", long("登录页做好了，扫码走的是第三方"));
await addTurn("tA", "sA", iso(20, 10, 6), iso(20, 10, 7), "继续", "好的，已经继续。");
setClock(20, 10, 8);
assert.equal(await retroStep(), "daily", "任务刚收尾一分钟，不整理；今天的收口没有脏日子，直接记上已跑");
assert.equal(await retroStep(), "idle");
assert.equal(prompts.length, 0, "还没到空闲，不调模型");
assert.equal((await retroStatus(null)).pending, 2, "两个回合排着");

setClock(20, 10, 10);
reply(stepJson([item("new1", D20, { title: "登录页" })], [{ event: "new1", day: D20, time: "10:02", who: "you", decision: "登录要能扫码", why: "你要求的", instead: null }]));
assert.equal(await retroStep(), "live");
assert.equal(prompts.length, 1, "只有正事那一回合送了模型");
assert.match(prompts[0]!, /做个登录页/);
assert.doesNotMatch(prompts[0]!, /已经继续/, "例行回合没混进提示词");
assert.match(prompts[0]!, /不贴原话/, "文风要求在提示词里");
const afterFirst = await ledger();
assert.equal(afterFirst[`turn:sA:${iso(20, 10, 0)}`], "done");
assert.equal(afterFirst[`turn:sA:${iso(20, 10, 6)}`], "skipped", "例行回合记 skipped");
const [login] = await db.select().from(retroEvents);
assert.equal(login!.title, "登录页");
assert.equal((await db.select().from(retroDecisions))[0]!.status, "candidate", "白天标的是候选");
assert.ok(events.includes("retro.updated"), "通知页面刷新");

// ── 2. 接着做的归回同一件事；审查结论跟着同一批 ─────────────────────────────
await addTurn("tA", "sA", iso(20, 11, 0), iso(20, 11, 10), "扫码换成短信验证码", long("改成短信验证码了"));
const [run] = await db.insert(freeReviewRuns).values({
  id: "rv1", taskId: "tA", reviewerName: "审查者", agentType: "claude", checkMode: "code", status: "done", createdAt: iso(20, 11, 11), updatedAt: iso(20, 11, 12),
}).returning();
await db.insert(freeReviewRounds).values({ id: "rr1", runId: run!.id, round: 1, status: "done", conclusion: "验证码没有限频，会被刷", startedAt: iso(20, 11, 11), endedAt: iso(20, 11, 12) });
setClock(20, 11, 15);
reply((prompt) => {
  assert.match(prompt, /"ref": "E1"/, "近期的事带着编号给模型");
  assert.match(prompt, /【审查】验证码没有限频/, "审查结论跟着这一批");
  return stepJson([item("E1", D20, { state: "landed", steps: [{ time: "11:00", who: "you", text: "扫码换成短信" }, { time: "11:12", who: "review", text: "验证码没限频" }] })]);
});
assert.equal(await retroStep(), "live");
assert.equal((await db.select().from(retroEvents)).length, 1, "没有另开一件");
const day20 = (await db.select().from(retroEventDays))[0]!;
assert.equal(JSON.parse(day20.steps).length, 4, "同一天的步骤并在一起");
assert.equal((await db.select().from(retroEvents))[0]!.state, "landed");
assert.equal((await ledger())["review:rr1"], "done");

// ── 3. 不合格：重试一次成功（老格式会话按时刻切） ─────────────────────────────
await addTurn("tB", "sB", iso(20, 11, 20), iso(20, 11, 30), "登录页文案改得口语一点", long("文案改好了"), true);
setClock(20, 11, 33);
reply(stepJson([item("new1", D20, { title: "登录文案", state: "finished" })]), stepJson([item("new1", D20, { title: "登录文案" })]));
assert.equal(await retroStep(), "live");
assert.equal(prompts.length, 4, "不合格那次之后又问了一次");
assert.match(prompts[2]!, /登录页文案改得口语一点/);
assert.doesNotMatch(prompts[2]!, /早上那句/, "老格式会话里早上那一回合没混进来");
assert.match(prompts[3]!, /上一次的输出不合格[\s\S]*state/, "把哪里不对喂回去");
assert.equal((await db.select().from(retroEvents)).length, 2);

// ── 4. 两次都不合格：记 failed 放弃 ───────────────────────────────────────────
await addTurn("tB", "sB", iso(20, 11, 40), iso(20, 11, 50), "文案再短一点", long("又改短了"), true);
setClock(20, 11, 53);
reply("这次就不输出 JSON 了", '{"items": [');
assert.equal(await retroStep(), "live");
assert.equal(prompts.length, 6);
assert.equal((await ledger())[`turn:sB:${iso(20, 11, 40)}`], "failed", "放弃也记账，不会无限重来");
assert.match((await retroStatus(null)).lastError ?? "", /两次都不合格/);

// ── 5. 执行器起不来：退避、不记账，过了退避期再整理 ───────────────────────────
await addTurn("tA", "sA", iso(20, 12, 0), iso(20, 12, 10), "加个记住登录", long("记住登录加好了"));
setClock(20, 12, 13);
reply(new Error("CLI 起不来"));
assert.equal(await retroStep(), "backoff");
assert.equal((await ledger())[`turn:sA:${iso(20, 12, 0)}`], undefined, "环境问题不记账");
assert.equal(await retroStep(), "backoff", "退避期内不再试");
assert.equal(prompts.length, 7);
setClock(20, 12, 24);
reply(stepJson([item("E1", D20)]));
assert.equal(await retroStep(), "live");
assert.equal((await ledger())[`turn:sA:${iso(20, 12, 0)}`], "done");

// ── 6. 每日收口：当天不跑；过零点第一次空闲跑；同一天不重跑 ───────────────────
setClock(20, 23, 0);
assert.equal(await retroStep(), "idle", "今天已经跑过（上线那会儿），不重跑");
setClock(21, 0, 30);
const keys = (await db.select().from(retroEvents)).map((e) => e.key);
reply((prompt) => {
  assert.match(prompt, /2026-11-20/);
  assert.match(prompt, /登录要能扫码/, "候选决策给模型挑");
  return JSON.stringify({
    merge: [{ into: "E1", from: ["E2"] }],
    events: [{ event: "E1", title: "登录页", summary: "做了登录页，扫码换成短信，文案也改了。", state: "landed", gist: "登录页做完", open: "验证码还没限频",
      steps: [{ time: "10:00", who: "you", text: "要做登录页", task: "T1" }, { time: "11:12", who: "review", text: "验证码没限频", task: "T1" }] }],
    decisions: [{ event: "E1", time: "11:00", who: "you", decision: "登录用短信验证码，不做扫码", why: "扫码依赖第三方", instead: "扫码登录", task: "T1" }],
  });
});
assert.equal(await retroStep(), "daily");
assert.equal(await retroStep(), "daily", "没有脏日子了，记下今天跑过");
assert.equal(await retroStep(), "idle");
assert.equal(prompts.length, 9, "收口只调了一次");
const merged = await db.select().from(retroEvents);
assert.equal(merged.filter((e) => !e.mergedInto).length, 1, "重复的事并成一件");
assert.equal(merged.find((e) => e.mergedInto)!.mergedInto, merged.find((e) => !e.mergedInto)!.key);
assert.equal((await db.select().from(retroDays))[0]!.dirty, false);
assert.ok(keys.length === 2);
{
  const res = await call(`/retro/events?projects=p1&from=${D20}&to=${D20}`);
  assert.equal(res.body.events.length, 1);
  const ev = res.body.events[0];
  assert.deepEqual(new Set(ev.tasks), new Set(["tA", "tB"]), "并进来的事挂的任务一起带上");
  assert.equal(ev.days[D20].open, "验证码还没限频");
  assert.equal(res.body.tasks.tA.title, "做登录页");
  const dec = await call("/retro/decisions?q=短信");
  assert.equal(dec.body.decisions.length, 1, "收口挑出的决策能按词搜到");
  assert.equal(dec.body.decisions[0].instead, "扫码登录");
  assert.equal(dec.body.decisions[0].eventTitle, "登录页", "决策自带出处的标题，页面不靠事的列表去查");
  assert.equal((await call("/retro/decisions?q=登录页")).body.decisions.length, 1, "出处的标题也能搜到");
  assert.equal((await call("/retro/events?q=不存在的词")).body.events.length, 0);
  const byKey = await call(`/retro/events?projects=p1&keys=${encodeURIComponent(ev.key)}&q=不存在的词`);
  assert.deepEqual(byKey.body.events.map((e: { key: string }) => e.key), [ev.key], "按 key 取回，不按搜索词筛");
  assert.equal((await call(`/retro/events?projects=p1&keys=`)).body.events.length, 0, "keys 给空就是一件都不要");
  assert.equal((await call(`/retro/events?projects=p1&q=${encodeURIComponent(`${" ".repeat(199)}登不存在的词`)}`)).body.events.length, 1,
    "搜索词只看前 200 个字（跟页面上同一份 retroTerms），超出的部分不参与筛");
}
// 「重启」：每日收口跑到哪天在库里，重新起来同一天不会再跑。
assert.equal((await db.select().from(retroMeta)).find((m) => m.key === "daily_ran_on")!.value, D21);
setClock(21, 8, 0);
assert.equal(await retroStep(), "idle", "同一天不重跑");

// ── 7. 停机错过的日子：开机补上 ───────────────────────────────────────────────
await addTurn("tA", "sA", iso(21, 9, 0), iso(21, 9, 10), "登录加上限频", long("加了每分钟三次的限频"));
setClock(21, 9, 13);
reply(stepJson([item("E1", D21, { steps: [{ time: "09:00", who: "you", text: "要加限频" }] })]));
assert.equal(await retroStep(), "live");
setClock(23, 9, 0); // 11-22 一整天没开
reply(JSON.stringify({ merge: [], events: [{ event: "E1", title: "登录页", summary: "s", state: "landed", gist: "限频加上了", open: null, steps: [{ time: "09:00", who: "agent", text: "加了限频" }] }], decisions: [] }));
assert.equal(await retroStep(), "daily", "错过的 11-21 补收");
assert.equal(await retroStep(), "daily");
assert.equal(prompts.length, 11);
assert.equal((await retroStatus(null)).dailyRanAt, new Date(clockMs).toISOString());
// 搜索跟页面同一份口径：早几天收尾时悬着的那句卡片上不摆，也就搜不到；那天是范围里最后一天时才算。
assert.equal((await call("/retro/events?q=还没限频")).body.events.length, 0);
assert.equal((await call(`/retro/events?q=还没限频&from=${D20}&to=${D20}`)).body.events.length, 1);

// ── 8. 补历史：从新到旧，隔一阵一批，补过的不再补 ─────────────────────────────
RETRO_TIMING.backfillGapMs = 90_000;
const backfill = (day: string) => (prompt: string) => {
  assert.match(prompt, /在补历史/);
  return stepJson([item("new1", day, { title: `历史 ${day}` })]);
};
reply(backfill(D20));
assert.equal(await retroStep(), "backfill");
assert.match(prompts.at(-1)!, /早上那句/, "最新的历史回合先补");
assert.equal(await retroStep(), "idle", "没到间隔不补下一批");
clockMs += 91_000;
reply(backfill(localDay(local(19, 12, 0))));
assert.equal(await retroStep(), "backfill");
assert.match(prompts.at(-1)!, /备份失败/);
clockMs += 91_000;
reply(backfill(localDay(local(18, 12, 0))));
assert.equal(await retroStep(), "backfill");
assert.match(prompts.at(-1)!, /每天跑/);
clockMs += 91_000;
assert.equal(await retroStep(), "idle", "补完了");
assert.equal((await retroStatus(null)).backlog, 0);
assert.equal(prompts.length, 14, "每个历史回合只补一次");

// ── 9. 先把没整理的处理掉：不等空闲 ───────────────────────────────────────────
await addTurn("tA", "sA", iso(23, 9, 0), iso(23, 9, 1), "登录页加个忘记密码", long("加好了"));
setClock(23, 9, 2);
assert.equal(await retroStep(), "idle", "一分钟前刚收尾，平时要等");
reply(stepJson([item("E1", localDay(local(23, 12, 0)))]));
const flushed = await post("/retro/flush", {});
assert.equal(flushed.status, 200);
await retroSettled();
assert.equal((await retroStatus(null)).pending, 0, "点了就处理掉");
assert.equal(prompts.length, 15);

// ── 10. 重新整理某一天 ────────────────────────────────────────────────────────
assert.equal((await post("/retro/redo", { projectId: "p1", day: "2026/11/21" })).status, 400);
assert.equal((await post("/retro/redo", { projectId: "nope", day: D21 })).status, 404);
reply(stepJson([item("new1", D21, { title: "限频（重整）" })]));
reply(JSON.stringify({ merge: [], events: [{ event: "E1", title: "登录限频", summary: "s", state: "landed", gist: "重整过", open: null, steps: [{ time: "09:00", who: "you", text: "要加限频" }] }], decisions: [] }));
const redo = await post("/retro/redo", { projectId: "p1", day: D21 });
assert.equal(redo.status, 200);
await retroSettled();
assert.equal(prompts.length, 17, "那天的回合重整一次 + 那天重新收口一次");
const units21 = (await db.select().from(retroUnits)).filter((u) => u.day === D21);
assert.equal(units21.length, 1, "那天的回合重新记账，不重复");
const ev21 = (await call(`/retro/events?from=${D21}&to=${D21}`)).body.events;
assert.equal(ev21.length, 1);
assert.equal(ev21[0].title, "登录限频");
assert.equal(ev21[0].days[D21].gist, "重整过");
assert.equal(replies.length, 0, "排好的回复都用掉了");
assert.equal((await call("/retro/status")).body.redo.length, 0);

// ── 11. 截断留哪 2000 件：按最后一次动静，跟页面排时间线同一份先后 ─────────────────
// 同一天 2001 件：2000 件凌晨 01:00 动过、整理得晚；1 件深夜 23:59 才动、整理得早。
// 按整理时间截会把深夜那件挤掉，页面眼里它却是当天最近的。
{
  const DAY = "2026-11-25";
  await db.insert(projects).values({ id: "p9", name: "截断项目", repoPath: "/tmp/none9", createdAt: iso(1, 0, 0) });
  const row = (key: string, time: string, updatedAt: string) => ({
    event: { key, projectId: "p9", title: key, summary: "s", state: "moving", firstDay: DAY, lastDay: DAY, mergedInto: null, factAt: updatedAt, createdAt: updatedAt, updatedAt },
    day: { eventKey: key, day: DAY, gist: "g", open: null, steps: JSON.stringify([{ time, who: "agent", text: "t", task: null }]), factAt: updatedAt, updatedAt },
  });
  const rows = [row("late", "23:59", "2026-11-26T00:00:00.000Z"), ...Array.from({ length: 2000 }, (_, i) => row(`early${i}`, "01:00", "2026-11-29T00:00:00.000Z"))];
  for (let i = 0; i < rows.length; i += 400) {
    const chunk = rows.slice(i, i + 400);
    await db.insert(retroEvents).values(chunk.map((r) => r.event));
    await db.insert(retroEventDays).values(chunk.map((r) => r.day));
  }
  const res = await call("/retro/events?projects=p9");
  assert.equal(res.body.truncated, true);
  assert.equal(res.body.events.length, 2000);
  assert.equal(res.body.events[0].key, "late", "当天最后动过的那件排最前、留在截断的 2000 件里");
}

// ── 12. 切整理档位：校验、回执带同一刻的修订号 ───────────────────────────────────
{
  const put = (body: unknown) => call("/retro/mode", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await put({ mode: "off" })).status, 400);
  const before = (await call("/retro/status")).body;
  const paused = await put({ mode: "paused" });
  assert.equal(paused.status, 200);
  assert.equal(paused.body.mode, "paused");
  assert.equal(paused.body.modeRevision, before.modeRevision + 1, "回执里的修订号就是这一次改档");
  const back = await put({ mode: "all" });
  assert.equal(back.body.mode, "all");
  assert.equal(back.body.modeRevision, before.modeRevision + 2);
  await retroSettled();
}

console.log("✓ test-retro-pipeline 全部通过");
process.exit(0);
