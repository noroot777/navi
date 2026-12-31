// 顾问的读取侧纯逻辑那一半（free-workflow/adviceModel.ts、task-detail/conversationAdviceRows.ts）。
// 浏览器那一半在 test-advice-dom.mjs。
//
// 盯的是：气泡上写的是不是实情（在看 / 有结论 / 等你定 / 没问成 / 没定就作废各写各的）；推翻、再请、手动请什么时候给；
// 会话里一次请顾问折成一颗、按记录的身份归（隔了一整轮的表态也归得回来，前后脚的两次不串），没有任何一句可认的按时刻插进去，
// 配不上记录的也不丢一条。
import assert from "node:assert/strict";
import {
  adviceBubbleText, adviceOverturnText, adviceRequestBlocker, adviceRequestable, adviceRuledText, adviceStanceLead, adviceUserPick, adviceVoidText,
  askingAdvice, canAskAgain, carriedNote, overturnAction, overturnResolutions,
} from "../src/free-workflow/adviceModel.ts";
import { conversationAdviceRows } from "../src/task-detail/conversationAdviceRows.ts";
import { adviceAnswerShown } from "../src/free-workflow/adviceModel.ts";

const at = (minute, second = 0) => `2026-12-20T10:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}.000Z`;
const submission = { need: "看成品", unrequested: "没有", dissolve: "不会", basis: "两处都有", next: "一起补", sites: [], alternative: null, userImpact: [], summary: "方向没错，漏了一处" };
const question = {
  summary: "草稿要不要出现", recommended: 1, recommendReason: "你说过只看成品",
  choices: [
    { label: "不出现", sees: "只有成品", loses: "草稿另找", resolution: "upheld" },
    { label: "先这样", sees: "偶尔有草稿", loses: "乱一点", resolution: "withdrawn" },
  ],
};
const advice = (patch) => ({
  id: "a1", taskId: "t", sessionId: "s-a1", overturnable: false, trigger: "breaker", status: "running", runId: "r1", round: 2, lineages: [], previousId: null, userNote: null,
  advisor: { agentType: "codex", executorId: null, model: null, reasoningEffort: null }, conclusion: null, submission: null, question: null,
  decidedBy: null, decidedAt: null, chosen: null, userReply: null, resolution: null, stance: null, overturned: null, aftermath: null,
  endedNote: null, createdAt: at(5), finishedAt: null, ...patch,
});
const decided = (patch) => advice({ status: "decided", decidedBy: "advisor", overturnable: true, conclusion: "incomplete", submission, finishedAt: at(6), ...patch });
const task = (patch = {}) => ({
  status: "done", stage: null, archived: false, handoff: null, mode: "single", parentId: null, reviewOf: null, workflowMode: "free",
  question: null, resumePrompt: null, ...patch,
});

// —— 气泡此刻写什么 ——
assert.deepEqual(adviceBubbleText(advice({})), { lead: "正在看", text: "方向对不对" });
assert.equal(adviceBubbleText(advice({ trigger: "dispute" })).text, "执行者说得对不对");
assert.equal(adviceBubbleText(advice({}), "先看两处入口").text, "先看两处入口", "在看的时候写它刚说完的那一句");
for (const [conclusion, label] of [["incomplete", "没修全"], ["wrong_approach", "做法不对"], ["requirement", "需求该调整"], ["out_of_scope", "超出本任务范围"], ["undecided", "判断不了"], ["unfounded", "审查意见不成立"]]) {
  assert.deepEqual(adviceBubbleText(decided({ conclusion })), { lead: label, text: submission.summary }, conclusion);
}
for (const status of ["failed", "stopped"]) {
  assert.deepEqual(adviceBubbleText(advice({ status, endedNote: "被停下了" })), { lead: "没有给出判断", text: "被停下了" }, `${status}：写明为什么`);
}
const again = advice({ trigger: "recurred", status: "awaiting_user", question });
assert.deepEqual(adviceBubbleText(again), { lead: "同一个问题又出现了", text: "这次由你来定" });
assert.equal(adviceBubbleText({ ...again, status: "decided", decidedBy: "user" }).text, "", "定完就不再说等你");
const dropped = decided({ status: "superseded", decidedBy: null, question, endedNote: "还没有定，任务又提了一个新问题" });
assert.equal(adviceVoidText(dropped), "还没有定，任务又提了一个新问题", "摆过题、没定就作废：写明为什么");
assert.equal(adviceVoidText(advice({ status: "superseded", endedNote: "任务已经换了方向" })), null, "什么都没给出来的，原因已经是气泡那一句");
assert.equal(adviceVoidText(again), null);
assert.equal(askingAdvice([decided({}), again]), again);
assert.equal(askingAdvice([decided({})]), null);

// —— 替你定了什么、你定了什么、推翻了什么 ——
assert.equal(adviceRuledText(decided({})), "把漏的地方一起补上");
assert.equal(adviceRuledText(decided({ conclusion: "wrong_approach" })), "换个做法改");
assert.equal(adviceRuledText(decided({ trigger: "dispute", conclusion: "unfounded" })), "这一轮不用改了");
assert.equal(adviceRuledText(decided({ trigger: "dispute" })), "让它接着改");
assert.equal(adviceRuledText(decided({ decidedBy: "user" })), null, "不是它定的不写替你定");
assert.equal(adviceUserPick(decided({ trigger: "dispute", decidedBy: "user", question, chosen: 2 })), "先这样");
assert.equal(adviceUserPick(decided({ trigger: "dispute", decidedBy: "user", question, resolution: "upheld" })), "让它接着改", "没走选项、直接裁的写裁的那一档");
assert.equal(adviceUserPick(decided({ decidedBy: "user", question, chosen: 2 })), null, "会话里紧跟着就有那句答复，不再写一遍");
assert.equal(adviceUserPick(decided({ decidedBy: "user", question, chosen: 2, quiet: true })), "先这样", "没叫醒执行者的，写在气泡里");
const quietly = decided({ decidedBy: "user", decidedAt: at(7, 1), question, chosen: 2, quiet: true, userReply: "先这样。你会看到：偶尔有草稿" });
const answerOf = (patch = {}) => ({ text: `【答复】\n${quietly.userReply}`, at: at(7), ...patch });
assert.equal(adviceAnswerShown(quietly, [answerOf()]), true, "那句答复已经画在会话里");
assert.equal(adviceAnswerShown(quietly, []), false);
assert.equal(adviceAnswerShown(quietly, [answerOf({ text: "【答复】\n别的" })]), false, "答的是别的题");
assert.equal(adviceAnswerShown(quietly, [answerOf({ at: at(2) })]), false, "这次顾问之前的同一句不算");
assert.equal(adviceAnswerShown(quietly, [answerOf({ text: quietly.userReply })]), false, "不是答复的同一句不算");
const flipped = decided({ overturned: { at: at(9), note: "只改列表" } });
assert.equal(adviceRuledText(flipped), null, "推翻了就不再写替你定");
assert.equal(adviceOverturnText(flipped), "你推翻了");
assert.equal(adviceOverturnText({ ...flipped, trigger: "dispute", resolution: "withdrawn" }), "你推翻了，改成这一轮不用改了");
assert.equal(adviceStanceLead(decided({ stance: { kind: "partial" } })), "执行者部分采纳");

// —— 推翻给不给 ——
const mine = decided({});
assert.deepEqual(overturnAction(mine, [], task()), { blocked: null });
assert.deepEqual(overturnAction(mine, [], task({ status: "running" })), { blocked: null }, "改方向的在跑时也收，那句话排着");
assert.equal(overturnAction({ ...mine, overturnable: false }, [], task()), null, "还作不作数由服务端判");
assert.equal(overturnAction(mine, [], task({ archived: true })), null);
const ruledRun = (dispute) => [{ id: "r1", rounds: [{ round: 2, dispute: { ruledBy: "advisor", resolution: "upheld", deferReason: null, debates: [], ...dispute } }] }];
const ruling = decided({ trigger: "dispute" });
assert.deepEqual(overturnResolutions(ruling, ruledRun({})), ["withdrawn"], "去掉顾问定的那一档");
assert.deepEqual(overturnResolutions(ruling, ruledRun({ deferReason: "不属于本任务" })), ["withdrawn", "deferred"]);
assert.equal(overturnAction(ruling, ruledRun({ ruledBy: "user" }), task()), null, "已经被你改过");
assert.match(overturnAction(ruling, ruledRun({}), task({ status: "running" })).blocked, /正在跑/, "改判要等停下");

// —— 手动请、再请 ——
const state = (patch = {}) => ({ advices: [], reviews: [], discussions: [], ...patch });
assert.equal(adviceRequestable(task()), true);
for (const patch of [{ parentId: "p" }, { reviewOf: "x" }, { archived: true }, { status: "backlog" }, { mode: "team" }, { workflowMode: "legacy" }]) {
  assert.equal(adviceRequestable(task(patch)), false, JSON.stringify(patch));
}
assert.equal(adviceRequestBlocker(task(), state()), null);
assert.match(adviceRequestBlocker(task(), null), /还在读/);
assert.match(adviceRequestBlocker(task(), state({ advices: [advice({})] })), /已经在看/);
assert.match(adviceRequestBlocker(task(), state({ reviews: [{ status: "reviewing", rounds: [] }] })), /审查正在进行/);
assert.match(adviceRequestBlocker(task(), state({ discussions: [{ status: "running" }] })), /正在讨论/);
assert.match(adviceRequestBlocker(task({ status: "running" }), state()), /正在跑/);
assert.match(adviceRequestBlocker(task({ question: "选哪个" }), state()), /等着答复/);
const lost = advice({ status: "failed", endedNote: "连不上", finishedAt: at(6) });
assert.equal(canAskAgain(lost, [lost], task(), state({ advices: [lost] })), true);
assert.equal(canAskAgain(lost, [lost, decided({ id: "a2" })], task(), state()), false, "只给最近那一次");
assert.equal(canAskAgain(mine, [mine], task(), state()), false, "有结论的不给");
assert.equal(carriedNote([advice({ id: "a0", userNote: "旧的" }), { ...lost, retryable: true, userNote: "只看乱码" }]), "只看乱码", "接着问：上次写的话先填上");
assert.equal(carriedNote([{ ...lost, retryable: false, userNote: "只看乱码" }]), "", "另起一次的不带");

// —— 会话里一次折成一行 ——
const event = (id, text, minute, notice) => ({ kind: "event", id, text: `〔系统〕${text}`, at: at(minute), variant: "note", notice });
const agent = (id, minute, sessionRole = "single", sessionId = sessionRole === "advisor" ? "s-a1" : "exec") => ({ kind: "agent", id, at: at(minute), endedAt: at(minute, 40), sessionRole, sessionId, segments: [], markdown: id });
const user = (id, text, minute, extra = {}) => ({ kind: "user", id, text, attachments: [], at: at(minute), ...extra });
const receipt = (adviceId) => ({ kind: "receipt", adviceId, advisorSession: `s-${adviceId}` });
const fold = (items, advices) => conversationAdviceRows(items.map((item) => ({ kind: "item", item })), { advices });
const ids = (rows) => rows.map((row) => (row.kind === "item" ? row.item.id : row.id));

const story = [
  user("u0", "做成品面板", 0), agent("w1", 1),
  event("asked", "已请顾问（codex）看方向。", 5, receipt("a1")),
  user("prompt", "【请你当顾问】…", 5, { bySystem: true, sessionRole: "advisor", sessionId: "s-a1" }),
  agent("adv", 5, "advisor"),
  event("verdict", "顾问（codex）的判断：没修全。\n已经交给执行者去改。", 6, receipt("a1")),
  user("hand", "【顾问看过这条任务的方向 · 照这个改】（顾问记录 a1）\n…", 6, { bySystem: true }),
  agent("w2", 7),
  event("stance", "执行者采纳了顾问的判断。", 8, receipt("a1")),
];
const one = fold(story, [mine]);
assert.deepEqual(ids(one), ["u0", "w1", "advice-lane:a1", "w2"], "隔了一整轮的表态也归进同一颗");
const lane = one[2];
assert.equal(lane.advice, mine);
assert.deepEqual(lane.items.map((item) => item.id), ["asked", "prompt", "adv", "verdict", "hand", "stance"], "原文一条不丢");
assert.deepEqual(lane.after, [], "平常照走的那句不写");

const orphan = fold(story, []);
assert.deepEqual(ids(orphan), ["u0", "w1", "advice-lane:a1", "w2"], "读不到记录也折成一颗");
assert.equal(orphan[2].advice, null);
assert.equal(orphan[2].items.length, 6);

const stopped = advice({ status: "stopped", endedNote: "被停下了", finishedAt: at(6) });
const halted = fold([agent("w1", 1), event("asked", "已请顾问（codex）看方向。", 5, receipt("a1")),
  event("end", "顾问这次没有给出判断：被停下了。修复没有自动开始；要接着改就点「按意见修复」，也可以再请顾问看一次。", 6, { kind: "alert", adviceId: "a1" })], [stopped]);
assert.deepEqual(halted[1].after, ["修复没有自动开始；要接着改就点「按意见修复」。"], "原因已经写在气泡里，再请有键：只留要你动手的那半句");

const recurred = { ...again, id: "a9", createdAt: at(12) };
const inserted = fold([agent("w1", 1), agent("w2", 10), agent("w3", 20)], [recurred]);
assert.deepEqual(ids(inserted), ["w1", "w2", "advice-lane:a9", "w3"], "不写旁注的那一种按时刻插进去");
assert.deepEqual(ids(fold([agent("w1", 1)], [advice({ trigger: "dispute" })])), ["w1"], "刚驳回、顾问还没开始看：先不占一行");
assert.deepEqual(ids(fold([], [recurred])), [], "会话还没读到时不单独冒一颗");

const twice = fold([
  event("q1", "已请顾问（codex）看方向。", 5, receipt("a1")), agent("s1", 5, "advisor"),
  event("v1", "顾问（codex）的判断：没修全。", 6, receipt("a1")), agent("w2", 7),
  event("q2", "已请顾问（codex）看方向。", 9, receipt("a2")), agent("s2", 9, "advisor", "s-a2"),
], [mine, advice({ id: "a2", trigger: "manual", sessionId: "s-a2", createdAt: at(9) })]);
assert.deepEqual(ids(twice), ["advice-lane:a1", "w2", "advice-lane:a2"]);
assert.deepEqual(twice[2].items.map((item) => item.id), ["q2", "s2"], "第二次说的话不并进第一次");

// 前后脚的两次：第二次的记录已经建好，第一次的话才落下来——按会话归，不按谁的时刻近。
const quick = fold([
  event("q1", "已请顾问（codex）看方向。", 5, { kind: "receipt", adviceId: "a1" }), agent("late", 5, "advisor", "s-a1"), agent("s2", 5, "advisor", "s-a2"),
], [advice({ createdAt: at(5) }), advice({ id: "a2", trigger: "manual", sessionId: "s-a2", createdAt: at(5) })]);
assert.deepEqual(quick.map((row) => [row.id, row.items.map((item) => item.id)]), [["advice-lane:a1", ["q1", "late"]], ["advice-lane:a2", ["s2"]]]);
const nobody = fold([event("q1", "已请顾问（codex）看方向。", 5, receipt("a1")), agent("stray", 5, "advisor", "s-x")], [mine]);
assert.deepEqual(nobody.map((row) => [row.id, row.advice?.id ?? null, row.items.map((item) => item.id)]),
  [["advice-lane:a1", "a1", ["q1"]], ["advice-lane:session:s-x", null, ["stray"]]], "认不出是哪一次的自己摆着，不塞给别的那一次");

// 看驳回的那几句：请你裁的、顾问裁的，都按带着的身份归；没带的原样留着。
const disputes = fold([
  event("ask", "顾问（codex）的判断：需求该调整。\n现在由你裁定", 6, { kind: "review.dispute", round: 1, runId: "r1", adviceId: "a1" }),
  event("ruled", "顾问裁定第 1 轮的未通过意见不用改了。", 7, { kind: "receipt", adviceId: "a2" }),
  event("bare", "执行者不认第 1 轮意见，等你裁定", 8, { kind: "review.dispute", round: 1, runId: "r1" }),
], [advice({ trigger: "dispute" }), advice({ id: "a2", trigger: "dispute", sessionId: null })]);
assert.deepEqual(ids(disputes), ["advice-lane:a1", "advice-lane:a2", "bare"]);

console.log("advice model ok");
