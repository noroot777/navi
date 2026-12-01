// 工作回顾的几道护栏（第 1 轮审查打回的那几类，真库、假模型，不起智能体）：
//  · 正文读不出来不当成没内容：记 unreadable、照样算「没整理」，文件回来、过了重试间隔再整理；
//  · 「继续」换来的一句很短的实质结论照样送模型；
//  · 新旧按事实发生的时刻认：补历史、同一天倒着补、收以前某天，都改不动事的现状和更晚写下的那句；
//  · 每日收口时执行器起不来：退避完当天接着收，不拖到明天；
//  · 归类候选不只看最近十天：这条任务以前归过的、还没了结的都列出来；
//  · 状态、「先处理掉」都按看得见的项目裁；
//  · 重整作业落库、分阶段：中途失败续跑不再清第二遍，前面建好的留着；
//  · 补历史补到头，不截在两个月；
//  · 前面排着的任务还在跑，后面空闲的任务照样轮得到；
//  · 删项目连工作回顾一起收掉，孤儿脏日子不再拿去调模型；
//  · 三档开关：只整理新的停补历史、暂停什么都不自动跑（连「先处理掉」也不认）、重整照做；切档立即生效，
//    正在跑的那一批不强停、状态说得清做完就停；暂停期间结算的回合切回来照常整理；收口（零个回合）时状态也说得出
//    在跑；带着接力目标机一起写的那一笔里切档也立即生效。
//
// 跑：npx tsx server/scripts/test-retro-guards.ts
import assert from "node:assert/strict";
import { localDay, type RetroMode, type RetroStatus } from "@navi/shared/retro";
import {
  addProject, addTask, addTurn, advance, consolidated, dayEvent, db, iso, item, ledger, local, long, prompts, replies, reply, schema,
  setClock, stepJson, worker, writeTranscript,
} from "./retro-fixture.js";

const { and, eq } = await import("drizzle-orm");
const { dirtyDays } = await import("../src/retro/consolidate.js");
const { deleteProjectRetro } = await import("../src/retro/merge.js");
const { RETRO_TIMING, retroStep, retroStatus, retroSettled, requestRetroFlush, requestRetroRedo } = worker;
const { retroEvents, retroEventDays, retroDays, retroMeta, retroRedo, retroUnits, sessionTurns } = schema;

const day = (d: number) => localDay(local(d, 12, 0));
const setMeta = (key: string, value: string) =>
  db.insert(retroMeta).values({ key, value }).onConflictDoUpdate({ target: retroMeta.key, set: { value } });
const eventByTitle = async (title: string) => (await db.select().from(retroEvents)).find((e) => e.title === title)!;
const dayRow = async (key: string, d: string) =>
  (await db.select().from(retroEventDays).where(and(eq(retroEventDays.eventKey, key), eq(retroEventDays.day, d)))).at(0);

await addProject("p1");
await addProject("p2");
await addTask("a1", "p1", "修备份");
await addTask("a2", "p1", "登录限频");
await addTask("b1", "p2", "别人的项目");
setClock(25, 9, 0);
await retroStatus(null); // 本功能 11-25 09:00 上线
RETRO_TIMING.backfillGapMs = Number.POSITIVE_INFINITY;
await setMeta("daily_ran_on", "9999-12-31"); // 先关掉每日收口，单独验

// ── 正文读不出来：记 unreadable，回来了再整理 ─────────────────────────────────
await addTurn("a1", "s1", iso(25, 10, 0), iso(25, 10, 5), "查一下备份为什么失败", long("查明是磁盘满了"), { write: false });
setClock(25, 10, 10);
assert.equal(await retroStep(), "live");
assert.equal(prompts.length, 0, "读不到就不送模型");
assert.equal((await ledger())[`turn:s1:${iso(25, 10, 0)}`], "unreadable", "不记成 skipped");
assert.equal((await retroStatus(null)).pending, 1, "照样算没整理");
assert.equal(await retroStep(), "idle", "没到重试间隔不再读");
writeTranscript("a1", "s1");
advance(31 * 60_000);
reply(stepJson([item("new1", day(25), { title: "备份失败", summary: "磁盘满了。" })]));
assert.equal(await retroStep(), "live");
assert.match(prompts[0]!, /查一下备份为什么失败/);
assert.equal((await ledger())[`turn:s1:${iso(25, 10, 0)}`], "done", "文件回来后照实整理");
const backup = await eventByTitle("备份失败");

// ── 「继续」换来一句很短的实质结论：要送模型 ─────────────────────────────────
await addTurn("a1", "s1", iso(25, 11, 0), iso(25, 11, 1), "继续", "查明是磁盘满了，已清理并恢复备份。");
setClock(25, 11, 5);
reply(stepJson([item("E1", day(25), { state: "landed", summary: "磁盘满了，清理后恢复。", gist: "备份恢复了" })]));
assert.equal(await retroStep(), "live");
assert.equal(prompts.length, 2, "短但有结论，送了");
assert.equal((await eventByTitle("备份失败")).state, "landed");

// ── 补历史的旧事实改不动现状；那件事最近一天标脏、留给收口重写来龙去脉 ─────────
await addTurn("a1", "s1", iso(24, 15, 0), iso(24, 15, 10), "备份脚本又报错", long("还没查出原因"));
await db.update(retroDays).set({ dirty: false }).where(eq(retroDays.day, day(25)));
RETRO_TIMING.backfillGapMs = 0;
reply((prompt) => {
  assert.match(prompt, /"later"[\s\S]*备份恢复了/, "后来的进展带给模型");
  return stepJson([item("E1", day(24), { state: "stuck", summary: "旧的总结", gist: "卡住了" })]);
});
assert.equal(await retroStep(), "backfill");
RETRO_TIMING.backfillGapMs = Number.POSITIVE_INFINITY;
let ev = await eventByTitle("备份失败");
assert.equal(ev.state, "landed", "旧事实不把落地了的改回卡住");
assert.equal(ev.summary, "磁盘满了，清理后恢复。");
assert.equal((await dayRow(backup.key, day(24)))!.gist, "卡住了", "那天自己的经过照写");
assert.equal((await db.select().from(retroDays).where(and(eq(retroDays.projectId, "p1"), eq(retroDays.day, day(25)))))[0]!.dirty, true, "最近一天标脏");

// ── 同一天倒着补：更早的那批改不动更晚写下的那句 ─────────────────────────────
await addTurn("a1", "s1b", iso(25, 9, 30), iso(25, 9, 40), "备份是不是又挂了", long("看起来还卡着"));
setClock(25, 11, 10);
reply(stepJson([item("E1", day(25), { state: "stuck", summary: "旧的", gist: "还卡着", steps: [{ time: "09:30", who: "you", text: "问是不是又挂了" }] })]));
assert.equal(await retroStep(), "live");
ev = await eventByTitle("备份失败");
assert.equal(ev.state, "landed");
const d25 = (await dayRow(backup.key, day(25)))!;
assert.equal(d25.gist, "备份恢复了", "更晚的那句留着");
assert.ok(JSON.parse(d25.steps).some((s: { text: string }) => s.text === "问是不是又挂了"), "步骤照样并进去");

// ── 收以前某天：只理那天，不改现状 ───────────────────────────────────────────
await setMeta("daily_ran_on", day(24));
reply((prompt) => {
  assert.match(prompt, /"after"[\s\S]*备份恢复了/, "收以前某天时带上后来的进展");
  return consolidated([dayEvent("E1", { title: "改掉的标题", summary: "收口写的旧总结", state: "stuck", gist: "24 号收口" })]);
});
assert.equal(await retroStep(), "daily");
ev = await eventByTitle("备份失败");
assert.equal(ev.state, "landed");
assert.equal(ev.summary, "磁盘满了，清理后恢复。");
assert.equal((await dayRow(backup.key, day(24)))!.gist, "24 号收口");
assert.equal(await retroStep(), "daily");

// ── 每日收口时执行器起不来：退避完当天接着收 ─────────────────────────────────
setClock(26, 8, 0);
reply(new Error("CLI 挂了"));
assert.equal(await retroStep(), "backoff");
advance(11 * 60_000);
reply((prompt) => {
  assert.match(prompt, new RegExp(day(25)));
  return consolidated([dayEvent("E1", { title: "备份失败", state: "landed", gist: "恢复了" })]);
});
assert.equal(await retroStep(), "daily", "没拖到明天");
assert.equal((await db.select().from(retroDays).where(and(eq(retroDays.projectId, "p1"), eq(retroDays.day, day(25)))))[0]!.dirty, false);
assert.equal(await retroStep(), "daily");
await setMeta("daily_ran_on", "9999-12-31");

// ── 归类候选：这条任务以前归过的、还没了结的，隔多久都列出来 ─────────────────
await addTurn("a2", "s2", iso(26, 9, 0), iso(26, 9, 5), "登录加限频", long("限频做了一半"));
setClock(26, 9, 10);
reply(stepJson([item("new1", day(26), { title: "登录限频", state: "stuck" })]));
assert.equal(await retroStep(), "live");
await addTurn("a1", "s1", iso(50, 10, 0), iso(50, 10, 5), "备份又要改", long("改成增量备份"));
setClock(50, 10, 10);
reply((prompt) => {
  assert.match(prompt, /备份失败/, "这条任务以前归过的事（已落地、二十多天前）也在候选里");
  assert.match(prompt, /登录限频/, "还卡着的事（二十多天前）也在候选里");
  return JSON.stringify({ skip: true });
});
assert.equal(await retroStep(), "live");

// ── 状态和「先处理掉」按看得见的项目裁 ───────────────────────────────────────
await addTurn("b1", "sb", iso(50, 10, 20), iso(50, 10, 21), "别人项目里的活", long("做完了"));
setClock(50, 10, 22);
assert.equal((await retroStatus(new Set(["p1"]))).pending, 0, "别人项目排着的不数");
assert.equal((await retroStatus(null)).pending, 1);
const before = prompts.length;
await requestRetroFlush(new Set(["p1"]));
await retroSettled();
assert.equal(prompts.length, before, "催不动看不见的项目");
reply("不是 JSON", "还不是");
await requestRetroFlush(new Set(["p2"]));
await retroSettled();
assert.equal((await ledger())[`turn:sb:${iso(50, 10, 20)}`], "failed");
assert.equal((await retroStatus(new Set(["p1"]))).lastError, null, "别人项目的失败原因不回");
assert.match((await retroStatus(new Set(["p2"]))).lastError ?? "", /不合格/);
await db.insert(retroRedo).values({ projectId: "p2", day: day(50), phase: "cleared", requestedAt: iso(50, 10, 0) });
assert.deepEqual((await retroStatus(new Set(["p1"]))).redo, [], "别人项目在重整哪天不回");
await db.delete(retroRedo);

// ── 重整中途失败：作业落库，续跑不再清第二遍 ─────────────────────────────────
await addTurn("a2", "s2", iso(50, 11, 0), iso(50, 11, 5), "限频改成按账号", long("改好了"));
setClock(50, 11, 10);
reply(stepJson([item("E1", day(50))]));
assert.equal(await retroStep(), "live");
setClock(51, 9, 0);
reply(stepJson([item("new1", day(50), { title: "重整一" })]), new Error("CLI 挂了"));
await requestRetroRedo("p1", day(50));
await retroSettled();
const job = (await db.select().from(retroRedo))[0]!;
assert.equal(job.phase, "cleared", "清过了这件事落了库");
assert.equal((await ledger())[`turn:s1:${iso(50, 10, 0)}`], "done", "第一批建好的留着");
assert.equal((await ledger())[`turn:s2:${iso(50, 11, 0)}`], undefined, "第二批还没建");
assert.deepEqual((await retroStatus(null)).redo, [{ projectId: "p1", day: day(50) }]);
advance(11 * 60_000);
const beforeResume = prompts.length;
reply(stepJson([item("new1", day(50), { title: "重整二" })]));
reply((prompt) => consolidated((prompt.match(/"ref": "E\d+"/g) ?? []).map((ref) => dayEvent(ref.slice(8, -1)))));
assert.equal(await retroStep(), "redo");
assert.equal(prompts.length, beforeResume + 2, "只建了第二批、收了一次口，第一批没被清掉重来");
assert.equal((await db.select().from(retroRedo)).length, 0, "做完才删作业");
assert.equal((await db.select().from(retroEventDays).where(eq(retroEventDays.day, day(50)))).length, 2, "第一批、第二批的经过都在");
assert.equal((await ledger())[`turn:s2:${iso(50, 11, 0)}`], "done");

// ── 补历史补到头：两个月以前的也补 ───────────────────────────────────────────
await db.insert(sessionTurns).values({ id: "old", sessionId: "s1", taskId: "a1", cwd: null, startedAt: new Date(2026, 6, 1, 10, 0).toISOString(), endedAt: new Date(2026, 6, 1, 10, 5).toISOString(), outcome: "completed" });
assert.equal((await retroStatus(null)).backlog, 1, "四个多月前的也算积压");
RETRO_TIMING.backfillGapMs = 0;
reply(JSON.stringify({ skip: true }));
assert.equal(await retroStep(), "backfill");
assert.equal((await retroStatus(null)).backlog, 0);
RETRO_TIMING.backfillGapMs = Number.POSITIVE_INFINITY;

// ── 前面排着的任务还在跑，后面空闲的照样轮得到 ───────────────────────────────
await addTurn("b1", "sb", iso(52, 8, 0), iso(52, 8, 1), "又一句", long("又做了"));
await db.insert(sessionTurns).values({ id: "open", sessionId: "sb", taskId: "b1", cwd: null, startedAt: iso(52, 8, 2), endedAt: null });
await addTurn("a1", "s1", iso(52, 8, 5), iso(52, 8, 6), "备份再看看", long("看了"));
setClock(52, 8, 20);
reply(JSON.stringify({ skip: true }));
assert.equal(await retroStep(), "live");
assert.equal((await ledger())[`turn:s1:${iso(52, 8, 5)}`], "skipped", "空闲的 a1 整理了");
assert.equal((await ledger())[`turn:sb:${iso(52, 8, 0)}`], undefined, "还在跑的 b1 等着");

// ── 删项目：工作回顾一起收掉，孤儿脏日子不再拿去收口 ─────────────────────────
await deleteProjectRetro("p2");
assert.equal((await db.select().from(retroUnits).where(eq(retroUnits.projectId, "p2"))).length, 0);
await db.insert(retroDays).values({ projectId: "ghost", day: day(40), dirty: true, consolidatedAt: null });
assert.equal((await dirtyDays(day(60))).some((d) => d.projectId === "ghost"), false, "项目不在了的脏日子不收");

// ── 三档开关 ─────────────────────────────────────────────────────────────────
const { patchAppSettings } = await import("../src/app-settings.js");
const setMode = async (retroMode: RetroMode) => { await patchAppSettings({ retroMode }); await retroSettled(); };
const meta = async (key: string) => (await db.select().from(retroMeta).where(eq(retroMeta.key, key))).at(0)?.value;
const p1 = new Set(["p1"]);
const skip = JSON.stringify({ skip: true });
const july = (d: number, m: number) => new Date(2026, 6, d, 10, m).toISOString();
replies.length = 0; // 前面几段排了、没轮到模型的回复（正文里没那个时段的回合不送模型）
await db.delete(sessionTurns).where(eq(sessionTurns.taskId, "b1")); // 这一段只看 p1，别让 b1 那几个回合插队
await db.update(retroDays).set({ dirty: false });
await setMeta("daily_ran_on", "9999-12-31");
RETRO_TIMING.backfillGapMs = 0;
assert.equal((await retroStatus(p1)).mode, "all", "出厂是整理新的并补历史");
assert.equal((await retroStatus(p1)).modeRevision, 0, "没改过档");
await addTurn("a1", "s-old", july(2, 0), july(2, 5), "七月初的备份方案", long("先按天备份"));
await addTurn("a1", "s-old", july(3, 0), july(3, 5), "备份改到夜里跑", long("改好了"));
assert.equal((await retroStatus(p1)).backlog, 2);

// 补历史补到一半切到「只整理新的」：这一批不强停，状态说得清做完就停；下一步不再补。
let midway = null as RetroStatus | null;
reply(async () => {
  await patchAppSettings({ retroMode: "live" });
  midway = await retroStatus(p1);
  return skip;
});
assert.equal(await retroStep(), "backfill");
await retroSettled();
assert.equal(midway?.mode, "live");
assert.equal(midway?.working, 1, "还在跑");
assert.equal(midway?.activity, "backfill");
assert.equal(midway?.stopping, true, "说得清这一批做完就停");
let st = await retroStatus(p1);
assert.equal(st.backlog, 1, "跑着的那一批照常做完");
assert.equal(st.stopping, false);
assert.equal(st.activity, null, "跑完就空闲");
assert.equal(await retroStep(), "idle", "只整理新的：补历史停下");
assert.equal((await retroStatus(p1)).backlog, 1);

// 只整理新的：新回合、每日收口照做。
await addTurn("a1", "s1", iso(53, 9, 0), iso(53, 9, 1), "备份改成每小时一次", long("改好了"));
setClock(53, 9, 10);
reply(skip);
assert.equal(await retroStep(), "live", "新回合照常整理");
await setMeta("daily_ran_on", day(52));
assert.equal(await retroStep(), "daily", "每日收口照做");
assert.equal(await meta("daily_ran_on"), day(53));
assert.equal(await retroStep(), "idle");

// 暂停：新回合、每日收口、补历史、打开页面时的「先处理掉」都不跑。
const revBeforePause = (await retroStatus(p1)).modeRevision;
await setMode("paused");
assert.equal((await retroStatus(p1)).modeRevision, revBeforePause + 1, "改一次档修订号加一");
await addTurn("a1", "s1", iso(53, 10, 0), iso(53, 10, 1), "暂停期间又说了一句", long("又改了"));
setClock(54, 10, 10);
await setMeta("daily_ran_on", day(53));
const beforePause = prompts.length;
assert.equal(await retroStep(), "idle", "暂停：什么都不自动跑");
await requestRetroFlush(p1);
await retroSettled();
assert.equal(prompts.length, beforePause, "先处理掉也不认");
st = await retroStatus(p1);
assert.equal(st.mode, "paused");
assert.equal(st.pending, 1, "暂停期间结算的回合照样记着没整理");
assert.equal(st.backlog, 1);
assert.equal(await meta("daily_ran_on"), day(53), "每日收口没跑");

// 暂停时用户点「重新整理这一天」照做；收口那一步一个回合都不数，状态照样说得出在跑。
let closing = null as RetroStatus | null;
reply(stepJson([item("new1", day(52), { title: "重整七" })]));
reply(async (prompt) => {
  closing = await retroStatus(p1);
  return consolidated((prompt.match(/"ref": "E\d+"/g) ?? []).map((ref) => dayEvent(ref.slice(8, -1))));
});
await requestRetroRedo("p1", day(52));
await retroSettled();
assert.equal((await db.select().from(retroRedo)).length, 0, "重整做完了");
assert.equal((await ledger())[`turn:s1:${iso(52, 8, 5)}`], "done", "那天的回合重新整理过");
assert.equal(prompts.length, beforePause + 2, "只做了重整和它的收口，别的没顺手跑");
assert.equal(closing?.working, 0);
assert.equal(closing?.activity, "redo", "收口时说得出在跑");
assert.equal(closing?.stopping, false, "重整是用户点的，暂停也不算该停的活");
assert.equal((await retroStatus(p1)).pending, 1);

// 切回来立即叫醒，不等下一圈：暂停期间的回合照常整理，每日收口补上；只整理新的，所以历史还停着。
// 走的是带着接力目标机的那一笔（自用模式下它在事务里自己写库），切档照样立即生效。
const { patchSettingsFor } = await import("../src/auth/personal-settings.js");
const { SINGLE_ACTOR } = await import("../src/auth/context.js");
reply(skip);
const revBeforeHandoff = (await retroStatus(p1)).modeRevision;
await patchSettingsFor(SINGLE_ACTOR, { handoffTargets: [], retroMode: "live" });
assert.equal((await retroStatus(p1)).modeRevision, revBeforeHandoff + 1, "事务里写的那一笔也加修订号");
await retroSettled();
assert.equal((await ledger())[`turn:s1:${iso(53, 10, 0)}`], "skipped", "暂停期间结算的回合恢复后照常整理");
assert.equal(await meta("daily_ran_on"), day(54), "每日收口补上了");
st = await retroStatus(p1);
assert.equal(st.pending, 0);
assert.equal(st.backlog, 1);
reply(skip);
await setMode("all");
assert.equal((await retroStatus(p1)).backlog, 0, "切回补历史接着补");
assert.equal(replies.length, 0, "排的回复都用掉了");
RETRO_TIMING.backfillGapMs = Number.POSITIVE_INFINITY;

console.log("✓ test-retro-guards 全部通过");
process.exit(0);
