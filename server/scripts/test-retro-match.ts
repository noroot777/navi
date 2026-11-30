// 工作回顾第 2 轮审查打回的两类（真库、假模型，不起智能体）：
//  · 事实时刻和内容是一对：合并时现状跟着更晚的事实走（不只抬时刻），同一天那句取更晚的那份，
//    合并后留下那件的最后一天标脏；清掉撑着现状的那天，剩下的最后一天标脏；
//  · 列出来的候选只是一部分：按内容检索全项目（关联旧事、四十件以上还在推进的都挤不掉它），
//    模型还能按词补查一次；每日收口也看得到这天没动静、但内容相近的事，能把这天的并回去；
// 以及同一轮的三条提示：重整遇到暂时读不到的正文不算做完；项目删了之后在途结果不落库；
// 自己项目的执行失败原因看得到。
//
// 跑：npx tsx server/scripts/test-retro-match.ts
import assert from "node:assert/strict";
import { localDay } from "@navi/shared/retro";
import {
  addProject, addTask, addTurn, advance, consolidated, dayEvent, db, iso, item, ledger, local, long, prompts, reply, schema,
  setClock, stepJson, worker, writeTranscript,
} from "./retro-fixture.js";

const { and, eq } = await import("drizzle-orm");
const { consolidateDay } = await import("../src/retro/consolidate.js");
const { clearDay, mergeEventInto } = await import("../src/retro/merge.js");
const { contextEvents, ledgerUnits } = await import("../src/retro/apply.js");
const { RETRO_TIMING, retroStep, retroStatus, retroSettled, requestRetroRedo } = worker;
const { projects, retroEvents, retroEventDays, retroEventTasks, retroDays, retroDecisions, retroMeta, retroRedo } = schema;

const day = (d: number) => localDay(local(d, 12, 0));
const stamp = iso(1, 0, 0);
const putEvent = (key: string, projectId: string, title: string, state: string, first: number, last: number, factAt: string, summary = title) =>
  db.insert(retroEvents).values({
    key, projectId, title, summary, state, firstDay: day(first), lastDay: day(last), mergedInto: null, factAt, createdAt: stamp, updatedAt: stamp,
  });
const putDay = (eventKey: string, d: number, gist: string, factAt: string, open: string | null = null) =>
  db.insert(retroEventDays).values({
    eventKey, day: day(d), gist, open, factAt, updatedAt: stamp, steps: JSON.stringify([{ time: "10:00", who: "agent", text: gist, task: null }]),
  });
const event = async (key: string) => (await db.select().from(retroEvents).where(eq(retroEvents.key, key)))[0]!;
const dayRow = async (key: string, d: number) =>
  (await db.select().from(retroEventDays).where(and(eq(retroEventDays.eventKey, key), eq(retroEventDays.day, day(d))))).at(0);
const dirty = async (projectId: string, d: number) =>
  (await db.select().from(retroDays).where(and(eq(retroDays.projectId, projectId), eq(retroDays.day, day(d))))).at(0)?.dirty ?? false;
/** 提示词里某一节的 JSON（节标题下可能先有一行括号说明）。 */
const section = (prompt: string, heading: string) =>
  JSON.parse(new RegExp(`## ${heading}\\n(?:（[^\\n]*\\n)?([\\s\\S]*?)\\n\\n## `).exec(prompt)![1]!) as { ref: string; title: string; found?: boolean }[];
const refOf = (list: { ref: string; title: string }[], title: string) => list.find((e) => e.title === title)!.ref;

// ── 跨天合并：误拆的那件今天已经落地，合并后留下的那件不能还挂着昨天的「卡住」 ───────
await addProject("m");
await putEvent("old", "m", "旧事项", "stuck", 29, 29, iso(29, 12, 0));
await putEvent("new", "m", "误拆的新事项", "landed", 29, 30, iso(30, 12, 0), "今天恢复了。");
await putDay("old", 29, "备份仍失败", iso(29, 12, 0));
await putDay("new", 29, "找到恢复方案", iso(29, 13, 0));
await putDay("new", 30, "备份已恢复", iso(30, 12, 0));
await db.insert(retroDays).values({ projectId: "m", day: day(29), dirty: true });
await consolidateDay(async (prompt) => {
  const events = section(prompt, "这天有动静的事");
  const into = refOf(events, "旧事项");
  return consolidated([dayEvent(into, { title: "备份恢复", summary: "昨天失败，今天已恢复。", state: "landed" })],
    { merge: [{ into, from: [refOf(events, "误拆的新事项")] }] });
}, "m", day(29));
let ev = await event("old");
assert.equal(ev.lastDay, day(30));
assert.equal(ev.factAt, iso(30, 12, 0));
assert.equal(ev.state, "landed", "现状跟着更晚的事实走，不留昨天的「卡住」");
assert.equal((await event("new")).mergedInto, "old");
assert.equal(await dirty("m", 29), false, "收的那天收完了");
assert.equal(await dirty("m", 30), true, "留下那件的最后一天标脏，交给那天的收口重写来龙去脉");

// ── 同一天合并：那天那句取事实更晚的那份（不管谁并进谁） ─────────────────────────
await putEvent("a", "m", "甲", "moving", 10, 10, iso(10, 15, 0));
await putEvent("b", "m", "乙", "moving", 10, 10, iso(10, 9, 0));
await putDay("a", 10, "下午定下了方案", iso(10, 15, 0));
await putDay("b", 10, "上午还在比较", iso(10, 9, 0), "还没定");
await db.transaction(async (tx) => mergeEventInto(tx, "a", "b", stamp));
const merged = (await dayRow("b", 10))!;
assert.equal(merged.gist, "下午定下了方案", "更晚的那句留下");
assert.equal(merged.open, null, "悬着的也跟着更晚的那份走");
assert.equal(merged.factAt, iso(10, 15, 0));
assert.equal(JSON.parse(merged.steps).length, 2, "步骤两边并到一起");

// ── 清掉撑着现状的那天：剩下的最后一天标脏，等收口按剩下的经过重写现状 ───────────
await putEvent("c", "m", "丙", "landed", 12, 13, iso(13, 10, 0));
await putDay("c", 12, "开始做", iso(12, 10, 0));
await putDay("c", 13, "做完了", iso(13, 10, 0));
await db.transaction(async (tx) => clearDay(tx, "m", day(13), stamp));
ev = await event("c");
assert.equal(ev.lastDay, day(12));
assert.equal(ev.factAt, iso(12, 10, 0));
assert.equal(await dirty("m", 12), true);

// ── 候选：四十件关联旧事挤不掉正在推进的那件 ─────────────────────────────────
await addProject("c");
await addTask("long", "c", "周会");
for (let i = 0; i < 40; i += 1) {
  await putEvent(`past-${i}`, "c", `已完成旧事${i}`, "landed", 29, 29, iso(29, 10, 0));
  await putDay(`past-${i}`, 29, "已完成", iso(29, 10, 0));
  await db.insert(retroEventTasks).values({ eventKey: `past-${i}`, taskId: "long" });
}
await putEvent("wanted", "c", "跨任务仍在推进的备份", "moving", 30, 30, iso(30, 10, 0));
await putDay("wanted", 30, "仍在推进", iso(30, 10, 0));
let ctx = await contextEvents("c", "long", [day(30)], { text: "继续推进备份" });
assert.equal(ctx.events.length, 40);
assert.ok([...ctx.refs.values()].includes("wanted"), "内容最像的在候选里");
ctx = await contextEvents("c", "long", [day(30)], { text: "随便聊聊别的" });
assert.ok([...ctx.refs.values()].includes("wanted"), "内容不像也照样在：还在推进的那一路有自己的名额");

// ── 候选：四十多件还在推进的，挤不掉内容最像的那件旧事 ───────────────────────
for (let i = 0; i < 45; i += 1) {
  await putEvent(`busy-${i}`, "c", `杂事${i}`, "moving", 28, 28, iso(28, 10, 0));
  await putDay(`busy-${i}`, 28, "还在弄", iso(28, 10, 0));
}
await putEvent("migrate", "c", "数据库迁移方案", "landed", 1, 1, iso(1, 10, 0), "定了先迁用户表。");
await putDay("migrate", 1, "迁移方案定了", iso(1, 10, 0));
ctx = await contextEvents("c", "long", [day(30)], { text: "接着做数据库迁移，把订单表也迁过去" });
assert.ok([...ctx.refs.values()].includes("migrate"), "一个月前落地的那件按内容捞得回来");

// ── 候选：字面也不像时，模型按词补查一次 ─────────────────────────────────────
await putEvent("script", "c", "旧的发布脚本整理", "landed", 2, 2, iso(2, 10, 0));
await putDay("script", 2, "整理了一半", iso(2, 10, 0));
await db.insert(retroMeta).values({ key: "daily_ran_on", value: "9999-12-31" });
RETRO_TIMING.backfillGapMs = Number.POSITIVE_INFINITY;
setClock(30, 9, 0);
await retroStatus(null); // 本功能 11-30 09:00 上线
await addTurn("long", "sl", iso(30, 10, 0), iso(30, 10, 5), "接着弄上回那个，把剩下的收尾", long("收尾了"));
setClock(30, 10, 10);
reply(
  (prompt) => {
    assert.doesNotMatch(prompt, /旧的发布脚本整理/, "第一次没列出来");
    assert.match(prompt, /只是一部分/, "提示词明说列出来的不是全部");
    return JSON.stringify({ lookup: ["发布脚本"] });
  },
  (prompt) => {
    const listed = section(prompt, "这个项目里可能接得上的事");
    const found = listed.find((e) => e.title === "旧的发布脚本整理");
    assert.equal(found?.found, true, "按词查到的补进来了");
    assert.match(prompt, /不能再查/);
    return stepJson([item(found!.ref, day(30), { state: "landed", gist: "收尾了" })]);
  },
);
assert.equal(await retroStep(), "live");
assert.equal((await ledger())[`turn:sl:${iso(30, 10, 0)}`], "done");
assert.equal((await dayRow("script", 30))?.gist, "收尾了", "接回了原来那件，没另开");

// ── 每日收口：这天的那件其实是一件没动静的旧事的接续，并回去 ─────────────────
await addProject("q");
await putEvent("y", "q", "备份增量方案", "landed", 5, 5, iso(5, 10, 0), "改成增量备份。");
await putDay("y", 5, "改成增量备份", iso(5, 10, 0));
await putEvent("x", "q", "增量备份的后续", "moving", 25, 25, iso(25, 10, 0));
await putDay("x", 25, "增量备份补了校验", iso(25, 10, 0));
await db.insert(retroDays).values({ projectId: "q", day: day(25), dirty: true });
const touched = await consolidateDay(async (prompt) => {
  const earlier = section(prompt, "这天没动静、但内容相近的别的事");
  const p = refOf(earlier, "备份增量方案");
  const e = refOf(section(prompt, "这天有动静的事"), "增量备份的后续");
  return consolidated([dayEvent(p, { title: "备份增量方案", state: "moving", gist: "补了校验" })], { merge: [{ into: p, from: [e] }] });
}, "q", day(25));
assert.equal((await event("x")).mergedInto, "y");
ev = await event("y");
assert.equal(ev.lastDay, day(25));
assert.equal(ev.state, "moving", "收的就是它的最后一天，现状照收口写");
assert.equal((await dayRow("y", 25))?.gist, "补了校验");
assert.equal(await dirty("q", 25), false);
assert.ok(touched.includes("y"));

// ── 重整遇到暂时读不到的正文：作业留着，读回来了才算做完 ─────────────────────
await addProject("r");
await addTask("rt", "r", "重整");
await addTurn("rt", "sr", iso(30, 11, 0), iso(30, 11, 5), "查日志", long("查到了"), { write: false });
setClock(30, 11, 10);
await requestRetroRedo("r", day(30));
await retroSettled();
assert.equal((await db.select().from(retroRedo)).length, 1, "还有没读出来的，作业不删");
assert.deepEqual((await retroStatus(new Set(["r"]))).redo, [{ projectId: "r", day: day(30) }]);
assert.equal(await retroStep(), "idle", "冷却里不空转");
writeTranscript("rt", "sr");
advance(31 * 60_000);
reply(stepJson([item("new1", day(30), { title: "查日志" })]));
assert.equal(await retroStep(), "redo");
assert.equal((await db.select().from(retroRedo)).length, 0, "读回来、建完才删");
assert.equal((await ledger())[`turn:sr:${iso(30, 11, 0)}`], "done");

// ── 自己项目的执行失败原因看得到，别人的看不到 ───────────────────────────────
await addTurn("rt", "sr", iso(30, 12, 0), iso(30, 12, 5), "再查一次", long("又查到了"));
setClock(30, 12, 10);
reply(new Error("CLI 起不来"));
assert.equal(await retroStep(), "backoff");
assert.match((await retroStatus(new Set(["r"]))).lastError ?? "", /CLI 起不来/);
assert.equal((await retroStatus(new Set(["c"]))).lastError, null);

// ── 项目删了：在途的结果、记账都不落库 ───────────────────────────────────────
await addProject("d");
await putEvent("de", "d", "要删的项目里的事", "moving", 20, 20, iso(20, 10, 0));
await putDay("de", 20, "做了一步", iso(20, 10, 0));
await db.insert(retroDays).values({ projectId: "d", day: day(20), dirty: true });
const gone = await consolidateDay(async () => {
  await db.delete(projects).where(eq(projects.id, "d"));
  return consolidated([dayEvent("E1", { state: "landed" })], {
    decisions: [{ event: "E1", time: "10:00", who: "you", decision: "定了", why: "因为", instead: null }],
  });
}, "d", day(20));
assert.deepEqual(gone, []);
assert.equal((await db.select().from(retroDecisions).where(eq(retroDecisions.projectId, "d"))).length, 0, "等模型时项目删了，决策不写");
assert.equal((await event("de")).state, "moving");
await ledgerUnits(db, [{ key: "turn:z:1", kind: "turn", taskId: "t", projectId: "d", sessionId: "z", startedAt: stamp, at: stamp }], "skipped", localDay);
assert.equal((await ledger())["turn:z:1"], undefined, "删了的项目不记账");

assert.equal(prompts.length, 4);
console.log("✓ test-retro-match 全部通过");
process.exit(0);
