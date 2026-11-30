// 工作回顾的纯函数那一半（不碰库、不起智能体）：
//  · 按回合切会话正文：新记录认 turnStartedAt，老记录按时刻粗切，没时刻的正文跟着前一段走；
//  · 例行回合的判据：两边都是明确的套话才算 —— 「继续」换来一句很短的实质结论也要送模型；
//  · 日子要真实存在（2026-02-30 不认）；
//  · 模型输出：从围栏/前后废话里抠出 JSON，形状不对时报出能直接喂回给模型的原因。
//
// 跑：npx tsx server/scripts/test-retro-slice.ts
import "./isolated-data.js"; // 第一行：transcript.ts 静态 import 了库，先把库指到临时目录
import assert from "node:assert/strict";
import type { ConvSeg } from "@navi/shared/session-output";
import { parseSessionOutput } from "@navi/shared/session-output";
import { isRetroDay, localDay } from "@navi/shared/retro";
import { isRoutine, sliceTurn, type UnitContent } from "../src/retro/transcript.js";
import { extractJson, parseConsolidateOutput, parseStepOutput, RetroOutputError } from "../src/retro/validate.js";
import type { RetroUnit } from "../src/retro/units.js";

const at = (h: number, m: number, s = 0) => new Date(2026, 10, 20, h, m, s).toISOString();
const RS = "\x1e";
const line = (obj: object) => `${RS}${JSON.stringify(obj)}\n`;

// ── 切回合：新记录 ───────────────────────────────────────────────────────────
{
  const t1 = at(10, 0);
  const t2 = at(10, 6);
  const md = [
    line({ t: "user", text: "做登录页", at: t1, seq: 1, turnStartedAt: t1 }),
    line({ t: "agent", at: t1, seq: 2, turnStartedAt: t1 }), "登录页做完了\n",
    line({ t: "system", text: "预约了审查", at: at(10, 3), aside: true, seq: 3, turnStartedAt: null }),
    line({ t: "agentEnd", at: at(10, 5), seq: 4, turnStartedAt: t1 }),
    line({ t: "user", text: "继续", at: t2, seq: 5, turnStartedAt: t2 }),
    line({ t: "agent", at: t2, seq: 6, turnStartedAt: t2 }), "好的\n",
    line({ t: "agentEnd", at: at(10, 7), seq: 7, turnStartedAt: t2 }),
  ].join("");
  const segs = parseSessionOutput(md);
  const first = sliceTurn(segs, t1, at(10, 5));
  assert.deepEqual(first.map((s) => [s.kind, s.text]), [["user", "做登录页"], ["agent", "登录页做完了"]], "新记录按回合身份切，回合外的旁注不算");
  const second = sliceTurn(segs, t2, at(10, 7));
  assert.deepEqual(second.map((s) => s.text), ["继续", "好的"], "第二回合只拿到自己的");
}

// ── 切回合：老记录（没有身份，按时刻粗切） ───────────────────────────────────
{
  const md = [
    line({ t: "user", text: "早上那句", at: at(8, 0) }), "早上的回复\n",
    line({ t: "agentEnd", at: at(8, 5) }),
    line({ t: "user", text: "改成短信验证码", at: at(11, 20) }), "改好了，扫码那条路去掉了\n",
    line({ t: "agentEnd", at: at(11, 30) }),
  ].join("");
  const segs = parseSessionOutput(md);
  const picked = sliceTurn(segs, at(11, 20, 1), at(11, 30));
  assert.deepEqual(picked.map((s) => s.text), ["改成短信验证码", "改好了，扫码那条路去掉了"],
    "用户那句比回合起点早一点点也算；早上那一回合不混进来");
  const noAt: ConvSeg[] = [{ kind: "user", text: "前一句", at: at(9, 0) }, { kind: "agent", text: "没有时刻的正文" }];
  assert.deepEqual(sliceTurn(noAt, at(11, 0), at(11, 10)), [], "没时刻的正文跟着前一段（9 点）走，不算进 11 点那一回合");
}

// ── 例行回合 ────────────────────────────────────────────────────────────────
{
  const unit: RetroUnit = { key: "turn:s:x", kind: "turn", taskId: "t", projectId: "p", sessionId: "s", startedAt: at(10, 0), at: at(10, 1) };
  const content = (you: string[], agent: string): UnitContent => ({ unit, you, relayed: [], agent, review: "" });
  assert.equal(isRoutine(content(["继续"], "好的，接着做。")), true, "「继续」+ 应一声是例行");
  assert.equal(isRoutine(content(["继续"], "好的，已经继续。")), true);
  assert.equal(isRoutine(content(["好的！"], "")), true, "带标点的「好的」也是");
  assert.equal(isRoutine(content([], "收到")), true, "没人说话、智能体也只应一声（系统续跑）是例行");
  assert.equal(isRoutine(content(["继续"], "查明失败原因是磁盘已满，已清理旧缓存并恢复备份。")), false, "很短但有实质结论，要送");
  assert.equal(isRoutine(content(["继续"], "已完成")), false, "说了「完成了」也是结果，要送");
  assert.equal(isRoutine(content(["继续"], "改".repeat(400))), false, "「继续」之后智能体交了一大段，要送");
  assert.equal(isRoutine(content(["继续，把扫码去掉"], "好")), false, "「继续」后面带了要求，要送");
  assert.equal(isRoutine({ unit, you: [], relayed: ["构建失败：缺依赖"], agent: "收到", review: "" }), false, "系统转进来的消息不当套话");
}

// ── 抠 JSON ─────────────────────────────────────────────────────────────────
{
  assert.deepEqual(extractJson('好的，结果如下：\n```json\n{"skip": true}\n```\n'), { skip: true }, "围栏里的认");
  assert.deepEqual(extractJson('前面一句 {"a": "含 } 的字符串", "b": {"c": 1}} 后面一句'), { a: "含 } 的字符串", b: { c: 1 } }, "字符串里的括号不算");
  assert.throws(() => extractJson('{"a": 1'), RetroOutputError, "没闭合的报不合格");
  assert.throws(() => extractJson("这次没什么可记的"), RetroOutputError, "没有对象的报不合格");
}

// ── 记步骤那一份的校验 ──────────────────────────────────────────────────────
{
  const day = localDay(at(10, 0));
  const refs = new Set(["E1"]);
  const days = new Set([day]);
  const item = { event: "E1", day, gist: "登录页做好了", open: null, state: "landed", summary: "做了登录页。", steps: [{ time: "10:00", who: "you", text: "要做登录页" }] };
  const ok = parseStepOutput({ items: [item], decisions: [{ event: "E1", day, time: "10:02", who: "you", decision: "不做扫码", why: "用不上", instead: "扫码登录" }] }, refs, days);
  assert.equal(ok.skip, false);
  assert.equal(parseStepOutput({ skip: true }, refs, days).skip, true, "skip 照收");
  const bad = (raw: unknown, pattern: RegExp, name: string) =>
    assert.throws(() => parseStepOutput(raw, refs, days), (e: Error) => e instanceof RetroOutputError && pattern.test(e.message), name);
  bad({ items: [{ ...item, event: "E9" }] }, /items\[0\]\.event/, "没列过的事编号不收");
  bad({ items: [{ ...item, event: "new1" }] }, /title/, "新事要标题");
  bad({ items: [{ ...item, day: "2026-01-01" }] }, /day/, "日子只能是这批回合所在的那几天");
  bad({ items: [{ ...item, state: "done" }] }, /state/, "状态只认那四种");
  bad({ items: [{ ...item, steps: [{ time: "25:00", who: "you", text: "x" }] }] }, /time/, "时刻要 HH:MM");
  bad({ items: [item, item] }, /两项/, "同一件事同一天只能一项");
  bad({ items: [] }, /skip/, "空 items 提示改用 skip");
  bad({ items: [item], decisions: [{ event: "E2", day, time: "10:00", who: "you", decision: "x", why: "y" }] }, /decisions\[0\]\.event/, "决策要指本次输出里的事");
  assert.deepEqual(parseStepOutput({ lookup: ["发布脚本"] }, refs, days, true), { lookup: ["发布脚本"] }, "还能补查时认 lookup");
  bad({ lookup: ["发布脚本"] }, /不能再 lookup/, "补查过一次就不能再查");
  assert.throws(() => parseStepOutput({ lookup: [] }, refs, days, true), /1–5 个/, "lookup 不能是空的");
}

// ── 每日收口那一份的校验 ────────────────────────────────────────────────────
{
  const refs = new Set(["E1", "E2", "E3"]);
  const tasks = new Set(["T1"]);
  const e = (event: string) => ({ event, title: "t", summary: "s", state: "moving", gist: "g", open: null, steps: [{ time: "09:00", who: "agent", text: "x", task: "T1" }] });
  const ok = parseConsolidateOutput({ merge: [{ into: "E1", from: ["E2"] }], events: [e("E1"), e("E3")], decisions: [{ event: "E2", time: "09:00", who: "you", decision: "d", why: "w", instead: null, task: "T9" }] }, refs, tasks, "2026-11-20");
  assert.equal(ok.decisions[0]!.day, "2026-11-20", "收口的决策日子就是那天");
  assert.equal(ok.decisions[0]!.task, null, "没编过号的任务当没说");
  assert.equal(ok.events[0]!.steps[0]!.task, "T1");
  assert.throws(() => parseConsolidateOutput({ merge: [{ into: "E1", from: ["E2"] }], events: [e("E2")] }, refs, tasks, "2026-11-20"), /已经并进/, "并走的事不能再单列");
  assert.throws(() => parseConsolidateOutput({ merge: [], events: [], decisions: [] }, refs, tasks, "2026-11-20"), /漏了 E1、E2、E3/, "空结果不能当收完了");
  assert.throws(() => parseConsolidateOutput({ merge: [{ into: "E1", from: ["E2"] }], events: [e("E1")] }, refs, tasks, "2026-11-20"), /漏了 E3/, "没被并走的每件都要给");
  assert.throws(() => parseConsolidateOutput({ merge: [{ into: "E1", from: ["E2", "E3"] }], events: [e("E1"), e("E1")] }, refs, tasks, "2026-11-20"), /不止一次/, "同一件给两份不收");
  assert.throws(() => parseConsolidateOutput({ merge: [{ into: "E1", from: ["E2"] }, { into: "E3", from: ["E2"] }], events: [] }, refs, tasks, "2026-11-20"), /不止一件/, "一件事不能并进两件");
  assert.throws(() => parseConsolidateOutput({ merge: [{ into: "E1", from: ["E2"] }, { into: "E2", from: ["E3"] }], events: [] }, refs, tasks, "2026-11-20"), RetroOutputError, "并走的事不能同时接收别的");

  // 这天没动静的 P：只能当 into；收下了东西的要给出这天的经过，没收下的不许出现。
  const earlier = new Set(["P1", "P2"]);
  const intoP = parseConsolidateOutput({ merge: [{ into: "P1", from: ["E1", "E2"] }], events: [e("P1"), e("E3")] }, refs, tasks, "2026-11-20", earlier);
  assert.deepEqual(intoP.events.map((x) => x.event), ["P1", "E3"]);
  assert.throws(() => parseConsolidateOutput({ merge: [{ into: "P1", from: ["E1", "E2"] }], events: [e("E3")] }, refs, tasks, "2026-11-20", earlier), /漏了 P1/, "收下了东西的 P 要给出");
  assert.throws(() => parseConsolidateOutput({ merge: [], events: [e("E1"), e("E2"), e("E3"), e("P2")] }, refs, tasks, "2026-11-20", earlier), /没有动静/, "没收下东西的 P 不出现");
  assert.throws(() => parseConsolidateOutput({ merge: [{ into: "E1", from: ["P1"] }], events: [e("E1"), e("E2"), e("E3")] }, refs, tasks, "2026-11-20", earlier), /from/, "P 不能被并走");
}

// ── 日子 ────────────────────────────────────────────────────────────────────
assert.equal(isRetroDay("2026-02-28"), true);
assert.equal(isRetroDay("2026-02-30"), false, "不存在的日子不认（不能顺延成三月）");
assert.equal(isRetroDay("2026/02/28"), false);

console.log("✓ test-retro-slice 全部通过");
