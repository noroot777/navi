// 用户对顾问那道题的决定（src/advice/asked.ts）：话收下和「他已经定了」是同一笔，所以一道题只定得下一次。
//
//   ① 话已经收下、执行者还没起跑：再选一次、再答一次都落空，待发送里只有一句；自己写的一句跟点选项一样只认那一次；
//   ② 提问已经被撤掉：同时点两个选项只有一个算数；还没发出去就撤回的，题回去等他重新选。认的都是哪一条消息、哪一次
//     提问：撤回另一条一样的话不影响它，旧题的选项答不到题面一样的新题上；
//   ③ 直接打的一句：送到了才算数，跟送达同一笔；当场引导进去的也算，来龙去脉下一轮补上；摆题之前就排着的话不算；
//     跑着的时候才定的不会被这一轮销掉；接力之后关系还在；
//   ④ 排了一阵才摆的题：换了方向、或者已经有别的问题，就不盖上去；顾问的裁定也不落到换过方向的任务上；
//   ⑤ 推翻顾问：连点两下只算一次，话也只有一句；没送出去就撤回的，当没推翻过；
//   ⑥ 选了到此为止、送达那一刻的取消没写成：照样不再自动复审，中途删掉审查者、
//     预约启动失败又放回去也一样；停下之后新挂的、用户自己预约的照常审；
//   ⑦ 选了到此为止、没补话：点选项、答题卡、提问已经撤掉三种都只记决定，不起执行者，那句答复写进会话正文一次，写不进去就整笔不算；
//     之后新开的审查拿得到这个决定；另外交代的活照做，后来新挂的
//     自动复审不受它影响。补了话的、任务没停在终态的照旧送给执行者；落库那一刻已经被别处定掉的，提问原样留着；
//     和执行者起跑撞在一起时，要么它起跑时就带得上，要么照旧排给它；接力之后「有没有叫醒过」不变；
//     两个窗口同时点，只记一次，不会拿没占到锁当成有活要送；
//   ⑧ 选了第几个只认他点的编号：选项文字互相包含也不会记错；光有一句话的（答复框、直接打的、引导进去的），哪怕第一行就是
//     选项原文，也只当他自己的话；答题卡给的编号对不上题的不收；
//   ⑨ 旧库里同一条任务的两次「进行中」能升级；记录条数给小数不报错。
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { joinQuestionAnswer, questionKey } from "@navi/shared/questions";
import { adviceChoiceText, adviceQuestionText } from "@navi/shared/review-advice";
import { parseSessionOutput } from "@navi/shared/session-output";
import * as fx from "./advice-fixture.js";

let failure: unknown = null;
try {
  const { deliverOwed } = await import("../src/advice/decide.js");
  const { adviceForTurn } = await import("../src/advice/answer.js");
  const { submittedAdviceOf } = await import("../src/advice/input.js");
  const { linkAdviceReply } = await import("../src/advice/asked.js");
  const { collectAdvices, adviceImportRows, relinkDecisions } = await import("../src/advice/handoff.js");
  const { adviceById, adviceValues } = await import("../src/advice/store.js");
  const { dbClient } = await import("../src/db/index.js");
  const { ensureReviewAdviceSchema } = await import("../src/db/schema-review-advice.js");
  const { cancelPendingMessage } = await import("../src/pending-cancel.js");
  const { beginDelivery, enqueueMessage, flushPendingWhenTurnIdle, markSent } = await import("../src/pending-messages.js");
  const { claimOwnTurn, releaseTurn } = await import("../src/runs.js");
  const { armFollowUpFreeReview, consumeFreeReviewReservation, readFreeReviewReservation, restoreFreeReviewReservation, startReservedFreeReview } =
    await import("../src/free-review-reservations.js");
  const { reserveFreeReview } = await import("../src/free-workflow.js");
  const { exportHandoffMessages } = await import("../src/handoff-messages.js");
  const { freeWorkflowStates } = await import("../src/db/schema.js");
  const { lastInputOf } = await import("../src/task-retry-turn.js");
  const { reviewRequestReference } = await import("../src/review-request-context.js");
  const { bus } = await import("../src/bus.js");
  const { setTaskQuestion } = await import("../src/task-question.js");
  const { db, tasks, freeReviewRounds, freeReviewRuns, reviewAdvices, scheduledMessages, settle, seed, review, turnsOf, advices, paper, question, post, timeline } = fx;

  const texts = question().choices.map(adviceChoiceText);
  const choose = (id: string, choice: number) => post(`/tasks/${id}/free-workflow/advice/${id}-a/choose`, { choice });
  /** 答题卡上勾了第几项、补了什么（web/src/task-detail/QuestionCard.tsx 发的就是这几样）。 */
  const tick = async (id: string, picked: number[], note = "", path = `/tasks/${id}/answer`) => {
    const row = await fx.task(id);
    const source = { question: row.question, questionOptions: JSON.parse(row.questionOptions ?? "[]") as string[] };
    const answer = joinQuestionAnswer(source.questionOptions, new Set(picked.map((option) => option - 1)), note);
    return post(path, { answer, answers: [answer], picked: [picked], questionKey: questionKey(source) });
  };
  const messages = async (id: string) => (await db.select().from(scheduledMessages).where(eq(scheduledMessages.taskId, id)));
  const live = async (id: string) => (await messages(id)).filter((message) => message.status !== "canceled");
  const advice = async (id: string) => (await adviceById(`${id}-a`))!;
  const clearQuestion = (id: string) => db.update(tasks).set({ question: null, questionOptions: null }).where(eq(tasks.id, id));
  /** 一条任务，顾问那道题记在账上；`asked` = 已经摆到任务上了。 */
  const waiting = async (id: string, asked = true, script: fx.Script = { reviews: [] }) => {
    await seed(id, script);
    await db.insert(reviewAdvices).values(adviceValues({ id: `${id}-a`, taskId: id, trigger: "manual", status: "awaiting_user", agentType: "opencode",
      epoch: 0, resumeEpoch: (await fx.task(id)).directionEpoch, question: question() }));
    if (asked) await deliverOwed(await advice(id));
  };
  const until = async (what: string, ready: () => Promise<boolean>) => {
    for (let i = 0; i < 400; i++) { if (await ready()) return; await new Promise((resolve) => setTimeout(resolve, 25)); }
    throw new Error(`等不到：${what}`);
  };
  const said = async (id: string, text: string) => { await enqueueMessage({ taskId: id, text }); flushPendingWhenTurnIdle(id); await settle(id); };

  // ── ① ──
  await waiting("held");
  const hold = claimOwnTurn("held", "dispatch");
  assert.ok(hold);
  assert.equal((await choose("held", 1)).status, 200);
  assert.deepEqual([(await advice("held")).status, (await advice("held")).chosen, (await fx.task("held")).question], ["decided", 1, null], "话收下的同时就定了");
  const again = await choose("held", 2);
  assert.equal(again.status, 409, "执行者还没起跑：再选一次落空");
  assert.equal((await post("/tasks/held/answer", { answer: texts[1] })).status, 409);
  assert.deepEqual((await live("held")).map((message) => message.text), [`【答复】\n${texts[0]}`], "只有一句");
  releaseTurn("held", hold);
  flushPendingWhenTurnIdle("held"); await settle("held");
  assert.equal(turnsOf("held").length, 1);
  assert.match(turnsOf("held")[0]!.prompt, /上面这句是用户被问到下面这件事之后说的/);
  assert.deepEqual([(await advice("held")).chosen, (await advice("held")).briefPending], [1, false]);

  await waiting("answered");
  assert.equal((await post("/tasks/answered/answer", { answer: "都别列了" })).status, 200);
  assert.deepEqual([(await advice("answered")).status, (await advice("answered")).chosen, (await advice("answered")).userReply], ["decided", null, "都别列了"], "从答复框答的，同一刻定下来");
  await settle("answered");

  // 自己写的那句也认点名的这一次：题换过就落空，不答到新题上；提问被撤掉了照样定得下这一道。
  const write = (id: string, note: string) => post(`/tasks/${id}/free-workflow/advice/${id}-a/choose`, { choice: null, note });
  await waiting("own");
  assert.equal((await write("own", " ")).status, 400, "什么都没写不收");
  assert.equal((await write("own", "草稿收进折叠里")).status, 200);
  assert.deepEqual([(await advice("own")).status, (await advice("own")).chosen, (await advice("own")).userReply], ["decided", null, "草稿收进折叠里"]);
  await settle("own");
  await waiting("own-swap");
  await setTaskQuestion({ taskId: "own-swap", waitOrigin: "ordinary", question: "是否删除所有草稿？", options: ["删除", "保留"] });
  const late = await write("own-swap", "我只想看成品");
  assert.deepEqual([late.status, late.body.stale], [409, true], "任务换了问题：旧题的话不收");
  assert.deepEqual([(await fx.task("own-swap")).question, (await live("own-swap")).length], ["是否删除所有草稿？", 0], "新题原样还在");
  await waiting("own-gone");
  await clearQuestion("own-gone");
  assert.equal((await write("own-gone", "按成品来")).status, 200);
  assert.equal((await advice("own-gone")).userReply, "按成品来");
  assert.equal((await write("own-gone", "再说一遍")).status, 409);
  await settle("own-gone");

  // ── ② ──
  await waiting("gone");
  await clearQuestion("gone");
  const held = claimOwnTurn("gone", "dispatch")!;
  const both = await Promise.all([choose("gone", 1), choose("gone", 2)]);
  assert.deepEqual(both.map((result) => result.status).sort(), [200, 409], "同时点两个选项，只有一个算数");
  const [first] = await live("gone");
  assert.equal((await live("gone")).length, 1);
  assert.equal(first!.text, texts[(await advice("gone")).chosen! - 1], "记下的就是送出去的那一个");
  const cancels = new Hono();
  cancels.delete("/:mid", (c) => cancelPendingMessage(c, c.req.param("mid")));
  assert.equal((await cancels.request(`/${first!.id}`, { method: "DELETE" })).status, 200);
  assert.deepEqual([(await advice("gone")).status, (await advice("gone")).chosen, (await advice("gone")).briefPending], ["awaiting_user", null, false], "撤回之后等他重新选");
  assert.equal((await post("/tasks/gone/free-workflow/review/repair", {})).status, 409);
  assert.equal((await choose("gone", 2)).status, 200);
  const other = await enqueueMessage({ taskId: "gone", text: "顺便把标题改短" });
  assert.equal((await cancels.request(`/${other.id}`, { method: "DELETE" })).status, 200);
  assert.equal((await advice("gone")).status, "decided", "撤回别的话不动它");
  releaseTurn("gone", held);
  flushPendingWhenTurnIdle("gone"); await settle("gone");
  assert.equal(turnsOf("gone").length, 1);
  assert.ok(turnsOf("gone")[0]!.prompt.includes(`用户选了：${texts[1]}`));

  // 撤回的是另一条一样的话：跟定它的那条消息没有关系。
  await waiting("twin");
  const twin = claimOwnTurn("twin", "dispatch")!;
  assert.equal((await choose("twin", 1)).status, 200);
  const copy = await enqueueMessage({ taskId: "twin", text: (await live("twin"))[0]!.text });
  assert.equal((await cancels.request(`/${copy.id}`, { method: "DELETE" })).status, 200);
  assert.deepEqual([(await advice("twin")).status, (await choose("twin", 2)).status, (await live("twin")).length], ["decided", 409, 1], "决定还在，不会排进第二句相反的话");
  releaseTurn("twin", twin);
  flushPendingWhenTurnIdle("twin"); await settle("twin");

  // 点了旧题的选项，请求读完旧记录之后题换成了题面一样、选项不同的另一道：答不到新题上。
  await waiting("swap");
  const execute = dbClient.execute.bind(dbClient);
  let resume = () => {};
  const paused = new Promise<void>((resolve) => { resume = resolve; });
  const reached = new Promise<void>((resolve) => {
    let armed = true;
    dbClient.execute = (async (input: Parameters<typeof execute>[0]) => {
      const result = await execute(input);
      if (armed && typeof input !== "string" && input.sql.includes('from "review_advices"') && (input.args as unknown[]).includes("swap-a")) { armed = false; resolve(); await paused; }
      return result;
    }) as typeof execute;
  });
  const click = choose("swap", 2);
  await reached;
  dbClient.execute = execute;
  await clearQuestion("swap");
  const changed = question();
  changed.choices[1] = { label: "保持现在的样子", sees: "现在列出来的都还在", loses: "后来的成品不会列出来" };
  await db.insert(reviewAdvices).values(adviceValues({ id: "swap-b", taskId: "swap", trigger: "manual", status: "awaiting_user", agentType: "opencode",
    epoch: 0, resumeEpoch: (await fx.task("swap")).directionEpoch, question: changed }));
  await deliverOwed((await adviceById("swap-b"))!);
  resume();
  assert.deepEqual([(await click).status, (await advice("swap")).status, (await adviceById("swap-b"))!.status], [409, "superseded", "awaiting_user"]);
  assert.equal((await fx.task("swap")).question, adviceQuestionText(changed), "新题还等着");

  // ── ③ ──
  await waiting("typed-run");
  await said("typed-run", "那就别管草稿了");
  assert.match(turnsOf("typed-run")[0]!.prompt, /写的是：那就别管草稿了/);
  assert.deepEqual([(await advice("typed-run")).userReply, (await advice("typed-run")).briefPending, (await fx.task("typed-run")).question], ["那就别管草稿了", false, null]);

  // 直接打的一句、第一次被拒收：题照样等着，自动复审也还挂着；重投收下了才一起落。
  const armed = async (id: string) => (await db.select().from(freeWorkflowStates).where(eq(freeWorkflowStates.taskId, id))).at(0)?.reviewArmed;
  const seen: unknown[] = [];
  await waiting("refused", true, { reviews: [], receipt: async (nth) => {
    if (nth === 1) return "refused";
    seen.push([(await advice("refused")).status, (await advice("refused")).handedAt, await armed("refused")]);
    return "accepted";
  } });
  await db.insert(freeWorkflowStates).values({ taskId: "refused", reviewArmed: true, reviewSource: "follow_up", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  await enqueueMessage({ taskId: "refused", text: "都别列了" }); flushPendingWhenTurnIdle("refused");
  await until("重投之后定下来", async () => (await advice("refused")).status === "decided");
  await settle("refused");
  assert.deepEqual(seen, [["awaiting_user", null, true]], "拒收那一次什么都没落下");
  assert.deepEqual([(await advice("refused")).chosen, (await advice("refused")).userReply], [null, "都别列了"]);

  // 引导进正在跑的那一轮（task-steer.ts 走的就是这几步）。送达落账写不成时，决定不单独丢：整笔重来。
  await waiting("steered");
  await clearQuestion("steered");
  const steer = (await beginDelivery((await enqueueMessage({ taskId: "steered", text: "都别列了" })).id))!;
  await linkAdviceReply("steered", steer.id);
  await db.run(sql.raw("CREATE TRIGGER no_decision BEFORE UPDATE OF status ON review_advices WHEN NEW.task_id = 'steered' BEGIN SELECT RAISE(ABORT, '写不进去'); END"));
  await assert.rejects(() => markSent(steer));
  assert.equal((await messages("steered"))[0]!.status, "pending", "没记成决定，也就没记成送达");
  await db.run(sql.raw("DROP TRIGGER no_decision"));
  await markSent(steer);
  assert.deepEqual([(await advice("steered")).status, (await messages("steered"))[0]!.status], ["decided", "sent"]);
  await said("steered", "接着干");
  assert.match(turnsOf("steered")[0]!.prompt, /用户先前被问到下面这件事，已经定了，原话是：都别列了/);
  assert.equal((await advice("steered")).briefPending, false);

  // 顾问还在看的时候就排下的话，不是在答后来摆出来的题：送它，题不动。
  await seed("earlier", { reviews: [] });
  const earlier = await enqueueMessage({ taskId: "earlier", text: "把标题改短" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await db.insert(reviewAdvices).values(adviceValues({ id: "earlier-a", taskId: "earlier", trigger: "manual", status: "awaiting_user", agentType: "opencode",
    epoch: 0, resumeEpoch: (await fx.task("earlier")).directionEpoch, question: question() }));
  await deliverOwed(await advice("earlier"));
  flushPendingWhenTurnIdle("earlier"); await settle("earlier");
  assert.deepEqual([(await messages("earlier")).find((message) => message.id === earlier.id)!.status, (await advice("earlier")).status, (await fx.task("earlier")).question],
    ["sent", "awaiting_user", adviceQuestionText(question())]);
  assert.equal((await choose("earlier", 1)).status, 200);
  await settle("earlier");

  // 选了还没送出去，别的话先起了一轮、输入却没被收下：不算交到，撤回照样能重新选。
  await waiting("untold");
  const lock = claimOwnTurn("untold", "dispatch")!;
  assert.equal((await choose("untold", 1)).status, 200);
  const turn = await adviceForTurn(await fx.task("untold"), "先看一眼", undefined);
  assert.match(turn.note, /用户先前被问到/);
  assert.equal((await advice("untold")).handedAt, null);
  assert.equal((await cancels.request(`/${(await live("untold"))[0]!.id}`, { method: "DELETE" })).status, 200);
  assert.equal((await advice("untold")).status, "awaiting_user");
  releaseTurn("untold", lock);

  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await seed("midway", { reviews: [], executor: async (_turn, nth) => { if (nth === 1) await gate; } });
  await enqueueMessage({ taskId: "midway", text: "先跑着" }); flushPendingWhenTurnIdle("midway");
  for (let i = 0; i < 200 && !turnsOf("midway").length; i++) await new Promise((resolve) => setTimeout(resolve, 25));
  await db.insert(reviewAdvices).values(adviceValues({ id: "midway-a", taskId: "midway", trigger: "manual", status: "awaiting_user", agentType: "opencode", epoch: 0, question: question() }));
  assert.equal((await choose("midway", 1)).status, 200);
  release(); await settle("midway");
  assert.deepEqual(turnsOf("midway").map((item) => item.prompt.includes("用户被问到下面这件事")), [false, true], "跑着的时候才定的，来龙去脉跟着下一轮走");
  assert.equal((await advice("midway")).briefPending, false);

  // 接力：占位和消息 id 到那边都换新的，关系跟着接上。
  await waiting("move");
  const [asking] = adviceImportRows("move", await collectAdvices("move"), "", "新的占位");
  assert.deepEqual([asking!.askedOccupancy, asking!.decisionMessageId], ["新的占位", null]);
  const moving = claimOwnTurn("move", "dispatch")!;
  assert.equal((await choose("move", 1)).status, 200);
  const carried = await exportHandoffMessages((await live("move")).map((message) => message.id));
  const imported = adviceImportRows("move", await collectAdvices("move"), "", null);
  relinkDecisions(imported, carried, [{ id: "新的消息" }]);
  assert.deepEqual([imported[0]!.status, imported[0]!.askedOccupancy, imported[0]!.decisionMessageId], ["decided", null, "新的消息"]);
  releaseTurn("move", moving);
  flushPendingWhenTurnIdle("move"); await settle("move");

  // ── ④ ──
  await waiting("late-other", false);
  await setTaskQuestion({ taskId: "late-other", waitOrigin: "ordinary", question: "要删除哪些成品？", options: ["都保留"] });
  await deliverOwed(await advice("late-other"));
  assert.deepEqual([(await fx.task("late-other")).question, (await advice("late-other")).status, (await advice("late-other")).resumeEpoch], ["要删除哪些成品？", "superseded", null], "不盖掉新问题");
  await waiting("late-turn", false);
  await db.update(tasks).set({ directionEpoch: 9 }).where(eq(tasks.id, "late-turn"));
  await deliverOwed(await advice("late-turn"));
  assert.deepEqual([(await fx.task("late-turn")).question, (await advice("late-turn")).status], [null, "superseded"]);
  // 同一笔欠账同时办两次，也只摆一次，不会把自己刚摆的收掉。
  await waiting("late-twice", false);
  await Promise.all([deliverOwed(await advice("late-twice")), deliverOwed(await advice("late-twice"))]);
  assert.deepEqual([(await fx.task("late-twice")).question, (await advice("late-twice")).status], [adviceQuestionText(question()), "awaiting_user"]);

  await seed("ruling", { reviews: [{ findings: ["成品里混进了别的任务的文件"] }], executor: async (item) => {
    await item.call("/free-workflow/review/dispute", { reason: "只在单线程里跑", summary: "这一条我认为不成立。" });
  } });
  await review("ruling"); await settle("ruling");
  const run = (await db.select().from(freeReviewRuns).where(eq(freeReviewRuns.taskId, "ruling")))[0]!;
  const row = adviceValues({ id: "ruling-a", taskId: "ruling", trigger: "dispute", status: "decided", decidedBy: "advisor", agentType: "opencode", runId: run.id, round: 1, epoch: 0,
    ...submittedAdviceOf(paper({ conclusion: "wrong_approach", sites: [], alternative: "先登记再写文件" }), { dispute: true, canDefer: false }),
    resumeEpoch: (await fx.task("ruling")).directionEpoch - 1 });
  await db.insert(reviewAdvices).values(row);
  await deliverOwed(await advice("ruling"));
  for (let i = 0; i < 200 && (await advice("ruling")).resumeEpoch !== null; i++) await new Promise((resolve) => setTimeout(resolve, 25));
  await settle("ruling");
  assert.equal((await db.select().from(freeReviewRounds).where(eq(freeReviewRounds.runId, run.id)))[0]!.disputeResolution, null, "换过方向的任务不替用户裁");
  assert.match(timeline("ruling"), /判断没能生效：任务已经换了方向/);

  // ── ⑤ ──
  await seed("over", { reviews: [] });
  await db.insert(reviewAdvices).values(adviceValues({ id: "over-a", taskId: "over", trigger: "manual", status: "decided", decidedBy: "advisor", agentType: "opencode", epoch: 0,
    ...submittedAdviceOf(paper(), { dispute: false, canDefer: false }) }));
  const overturn = (note: string) => post("/tasks/over/free-workflow/advice/over-a/overturn", { note });
  assert.deepEqual((await Promise.all([overturn("别动列表"), overturn("别动详情")])).map((result) => result.status).sort(), [200, 409]);
  await settle("over");
  // 推翻的那句话还没送出去就撤回：当没推翻过。
  await db.insert(reviewAdvices).values(adviceValues({ id: "over-b", taskId: "over", trigger: "manual", status: "decided", decidedBy: "advisor", agentType: "opencode", epoch: 0,
    ...submittedAdviceOf(paper(), { dispute: false, canDefer: false }) }));
  const busy = claimOwnTurn("over", "dispatch")!;
  assert.equal((await post("/tasks/over/free-workflow/advice/over-b/overturn", { note: "都别动" })).status, 200);
  const back = (await adviceById("over-b"))!;
  assert.ok(back.overturnedAt && back.decisionMessageId);
  assert.equal((await cancels.request(`/${back.decisionMessageId}`, { method: "DELETE" })).status, 200);
  assert.deepEqual([(await adviceById("over-b"))!.overturnedAt, (await advice("over")).overturnedAt !== null], [null, true]);
  releaseTurn("over", busy);
  assert.equal((await live("over")).length, 1);
  assert.ok((await live("over"))[0]!.text.includes((await advice("over")).overturnNote!));

  // ── ⑥ ──
  await fx.useAdvisor(true);
  await seed("halt", { reviews: [{ findings: ["成品里混进了别的任务的文件"] }, { findings: ["成品里还是混进了别的任务的文件"], recurs: { "1": "1.1.1" } },
    { findings: ["标题太长"] }, "pass"],
    advisor: async (turn) => { await turn.call("/free-workflow/advice/submit", paper({ conclusion: "requirement", sites: [], question: question() })); },
    // 停下的那一轮还在跑，审查者的配置被删了：预约还是原来那条。
    executor: async (_turn, nth) => { if (nth === 2) assert.equal((await fx.app.request("/reviewer-profiles/leaving", { method: "DELETE" })).status, 200); } });
  await db.insert(fx.reviewerProfiles).values({ id: "leaving", name: "要走的", agentType: "qwen", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" });
  await review("halt", 3, "leaving"); await settle("halt");
  const [asks] = await advices("halt");
  const slot = async () => (await db.select().from(freeWorkflowStates).where(eq(freeWorkflowStates.taskId, "halt")))[0]!;
  assert.deepEqual([asks!.status, (await slot()).reviewArmed, (await slot()).reviewSource], ["awaiting_user", true, "follow_up"]);
  await db.run(sql.raw("CREATE TRIGGER no_handed BEFORE UPDATE OF handed_at ON review_advices WHEN NEW.task_id = 'halt' AND NEW.handed_at IS NOT NULL BEGIN SELECT RAISE(ABORT, '写不进去'); END"));
  assert.equal((await post(`/tasks/halt/free-workflow/advice/${asks!.id}/choose`, { choice: 3, note: "辛苦了" })).status, 200);
  await settle("halt");
  const stopped = (await adviceById(asks!.id))!;
  assert.deepEqual([stopped.status, stopped.chosen, stopped.handedAt], ["decided", 3, null], "决定落了库，送达那一刻的取消没写成");
  assert.deepEqual([turnsOf("halt", "executor").length, turnsOf("halt", "reviewer").length, await armed("halt")], [2, 2, false], "不再自动复审，预约也收掉了");
  assert.match(timeline("halt"), /你选了到此为止，自动复审已取消/);
  // 停下之后用户自己预约的照常审；那一轮没通过、新挂上的自动续轮也照常审，都不归旧的那个决定管。
  await reserveFreeReview("halt", { reviewerId: "reviewer", checkMode: "logic", retryLimit: 1 });
  await said("halt", "再改一处");
  assert.deepEqual(turnsOf("halt").slice(5).map((turn) => turn.who), ["executor", "reviewer", "executor", "reviewer"]);
  await db.run(sql.raw("DROP TRIGGER no_handed"));
  // 停下之前挂的那条，启动失败又放回来：还是那一条，不审。
  const [chain] = await db.select().from(freeReviewRuns).where(eq(freeReviewRuns.taskId, "halt"));
  assert.ok(await armFollowUpFreeReview("halt", chain!, new Date(Date.parse(stopped.decidedAt!) - 1000).toISOString()));
  const before = await readFreeReviewReservation("halt");
  assert.ok(await restoreFreeReviewReservation("halt", before, (await consumeFreeReviewReservation("halt", before))!));
  const started: string[] = [];
  await startReservedFreeReview("halt", await readFreeReviewReservation("halt"), { continueRun: async () => started.push("续轮"), startNew: async () => started.push("新的") });
  assert.deepEqual([started, await armed("halt")], [[], false]);
  await fx.useAdvisor(false);

  // ── ⑦ ──
  const arm = (id: string) => db.insert(freeWorkflowStates).values({ taskId: id, reviewArmed: true, reviewSource: "follow_up", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  const quiet = async (id: string) => [(await advice(id)).status, (await advice(id)).chosen, (await fx.task(id)).question, (await fx.task(id)).status, (await live(id)).length, turnsOf(id).length, await armed(id)];
  const done = ["decided", 3, null, "done", 0, 0, false];
  await waiting("quiet"); await arm("quiet");
  assert.equal((await choose("quiet", 3)).status, 200);
  assert.equal((await choose("quiet", 1)).status, 409, "定过了就不再收");
  await settle("quiet");
  assert.deepEqual(await quiet("quiet"), done, "点选项：只记决定");
  await waiting("quiet-card"); await arm("quiet-card");
  const card = await tick("quiet-card", [3]);
  assert.deepEqual([card.status, card.body.resumed], [200, false]);
  await settle("quiet-card");
  assert.deepEqual(await quiet("quiet-card"), done, "从答题卡答也一样");
  assert.equal(JSON.parse((await fx.task("quiet-card")).questionHistory!).at(-1).answer, texts[2], "问答记录照样留着");
  await waiting("quiet-gone"); await arm("quiet-gone"); await clearQuestion("quiet-gone");
  assert.equal((await choose("quiet-gone", 3)).status, 200);
  await settle("quiet-gone");
  assert.deepEqual(await quiet("quiet-gone"), done, "提问已经撤掉也一样");
  // 那句答复写进执行者那条会话的正文，只有一句；不属于任何回合，「重试上一回合」不会把它当要重投的话。
  for (const id of ["quiet", "quiet-card", "quiet-gone"]) {
    const record = JSON.parse((await fx.task(id)).questionHistory ?? "[]").at(-1);
    const users = parseSessionOutput(timeline(id)).filter((seg) => seg.kind === "user");
    assert.deepEqual(users.map((seg) => [seg.text, seg.answerIds ?? [], seg.turnStartedAt]), [[`【答复】\n${texts[2]}`, id === "quiet-gone" ? [] : [record.id], null]], id);
    assert.ok(users[0]!.at! <= (await advice(id)).decidedAt!, "先答的、后定的：页面凭它认出是同一下");
    assert.equal(lastInputOf(timeline(id)), null, id);
  }
  // 之后新开的审查：需求材料里带着他定过什么；没定过的一个字不多。
  const evidence = join(fx.root, "runs", "quiet", "request");
  mkdirSync(evidence, { recursive: true });
  const requested = async (id: string) => { await reviewRequestReference(await fx.task(id), evidence); return readFileSync(join(evidence, "request-context.md"), "utf8"); };
  const told = await requested("quiet");
  for (const part of ["用户已经定过的取舍", question().summary, texts[2]!, "【到此为止】"]) assert.ok(told.includes(part), part);
  await waiting("undecided");
  assert.ok(!(await requested("undecided")).includes("用户已经定过的取舍"));
  // 正文写不进去：整笔不算，页面上不冒出那句，题还摆着；好了再点一次就记下，正文里也只有一句。两个入口一样。
  for (const [id, gone] of [["quiet-unwritten", false], ["quiet-unwritten-gone", true]] as const) {
    await waiting(id); await arm(id);
    if (gone) await clearQuestion(id);
    const file = join(fx.root, "runs", id, `${id}-exec.md`);
    rmSync(file); mkdirSync(file);
    const seen: string[] = [];
    const off = bus.subscribe((event) => { if (event.type === "conversation.turn" && event.taskId === id) seen.push(event.text); });
    const failed = await choose(id, 3);
    assert.equal(failed.status, 409);
    assert.match(failed.body.error, /没能写进会话记录/);
    assert.ok(!failed.body.stale, "不是题过期了，选项留着让他再点");
    assert.deepEqual([(await advice(id)).status, !!(await fx.task(id)).question, await armed(id), seen], ["awaiting_user", !gone, true, []], id);
    rmSync(file, { recursive: true }); writeFileSync(file, "做完了\n");
    assert.equal((await choose(id, 3)).status, 200);
    off();
    await settle(id);
    assert.deepEqual(await quiet(id), done, id);
    assert.deepEqual([seen, parseSessionOutput(timeline(id)).filter((seg) => seg.kind === "user").length], [[`【答复】\n${texts[2]}`], 1], id);
  }
  // 之后他另外交代的活照做：带上先前那个决定，但不拦着；这时挂着的自动复审是后来的，不被它收掉。
  await db.update(freeWorkflowStates).set({ reviewArmed: true, reviewSource: "follow_up" }).where(eq(freeWorkflowStates.taskId, "quiet"));
  const resumed = await adviceForTurn(await fx.task("quiet"), "把标题改短", undefined);
  assert.deepEqual([(await advice("quiet")).handedAt, (await advice("quiet")).briefPending], [null, true], "还没有哪一轮带上它");
  assert.match(resumed.note, /先前被问到[\s\S]*那时定的是到此为止[\s\S]*这一轮只做现在交代你的/);
  assert.ok(!resumed.note.includes("不要再改代码"));
  await resumed.told!();
  assert.equal(await armed("quiet"), true);
  assert.ok((await advice("quiet")).handedAt);
  // 补了话、任务没停在终态：照旧送给执行者。
  await waiting("quiet-note");
  assert.equal((await post("/tasks/quiet-note/free-workflow/advice/quiet-note-a/choose", { choice: 3, note: "把标题改短" })).status, 200);
  await settle("quiet-note");
  assert.match(turnsOf("quiet-note")[0]!.prompt, /把标题改短[\s\S]*不要再改代码/);
  const partly = await requested("quiet-note");
  assert.match(partly, /把标题改短\n   他选了到此为止，但另外补了话：补的那些照样要做到/);
  assert.ok(!partly.includes("【到此为止】"), "补了话的，不替他说成整个问题都不改");
  await waiting("quiet-paused");
  await db.update(tasks).set({ status: "paused" }).where(eq(tasks.id, "quiet-paused"));
  assert.equal((await tick("quiet-paused", [3])).status, 200);
  await settle("quiet-paused");
  assert.equal(turnsOf("quiet-paused").length, 1);
  // 读完之后、落库之前那道题被别处定掉：整笔不算，提问不会被白白收掉。
  await waiting("quiet-late");
  await db.run(sql.raw("CREATE TRIGGER taken AFTER UPDATE OF question ON tasks WHEN NEW.id = 'quiet-late' BEGIN UPDATE review_advices SET status = 'superseded' WHERE task_id = 'quiet-late'; END"));
  assert.equal((await choose("quiet-late", 3)).status, 409);
  await db.run(sql.raw("DROP TRIGGER taken"));
  assert.deepEqual([(await advice("quiet-late")).status, (await fx.task("quiet-late")).question], ["awaiting_user", adviceQuestionText(question())]);

  // 执行者已经占住回合（状态还没写成在跑）：不能悄悄记下，照旧排给它。
  for (const [id, gone] of [["quiet-busy", false], ["quiet-busy-gone", true]] as const) {
    await waiting(id);
    if (gone) await clearQuestion(id);
    const starting = claimOwnTurn(id, "single")!;
    assert.equal((await choose(id, 3)).status, 200);
    assert.deepEqual([(await live(id)).length, (await advice(id)).quiet, (await advice(id)).handedAt], [1, false, null]);
    releaseTurn(id, starting);
    flushPendingWhenTurnIdle(id); await settle(id);
    assert.equal(turnsOf(id).length, 1);
    assert.ok(turnsOf(id)[0]!.prompt.includes(`用户选了：${texts[2]}`));
  }
  // 反过来，正在记的时候执行者占不到回合；记完之后起跑的那一轮带得上，正常结束就算交到。
  await waiting("quiet-first");
  const transact = db.transaction.bind(db);
  const claims: unknown[] = [];
  db.transaction = (async (...args: Parameters<typeof transact>) => { claims.push(claimOwnTurn("quiet-first", "single")); return transact(...args); }) as typeof db.transaction;
  const recorded = await choose("quiet-first", 3).finally(() => { db.transaction = transact; });
  assert.deepEqual([recorded.status, claims.length > 0, claims.every((claim) => claim === null)], [200, true, true]);
  await said("quiet-first", "把标题改短");
  assert.match(turnsOf("quiet-first")[0]!.prompt, /那时定的是到此为止/);
  assert.equal((await advice("quiet-first")).briefPending, false);
  // 两个窗口同时点：第二个在第一个占着锁、还没落库的时候进来。等它落完，这一个落空，谁也没叫醒执行者。
  for (const [id, gone] of [["twice", false], ["twice-gone", true]] as const) {
    await waiting(id); await arm(id);
    if (gone) await clearQuestion(id);
    let later: ReturnType<typeof choose> | undefined;
    db.transaction = (async (...args: Parameters<typeof transact>) => {
      if (!later) { later = choose(id, 3); await new Promise((resolve) => setTimeout(resolve, 200)); }
      return transact(...args);
    }) as typeof db.transaction;
    const sooner = await choose(id, 3).finally(() => { db.transaction = transact; });
    assert.deepEqual([sooner.status, (await later!).status], [200, 409], id);
    await settle(id);
    assert.deepEqual(await quiet(id), done, id);
  }
  // 锁一直被不是执行者的事占着：什么都不记，请他再点。
  await waiting("occupied");
  const relay = claimOwnTurn("occupied", "handoff")!;
  const turnedAway = await choose("occupied", 3);
  assert.deepEqual([turnedAway.status, (await advice("occupied")).status, (await live("occupied")).length], [409, "awaiting_user", 0]);
  assert.match(turnedAway.body.error, /过一会儿再选/);
  releaseTurn("occupied", relay);
  assert.equal((await choose("occupied", 3)).status, 200);
  assert.equal((await advice("occupied")).quiet, true);
  // 接力：叫醒过执行者的那一条，到那边不会变成「没叫醒」。
  const { adviceViews } = await import("../src/advice/store.js");
  for (const [id, expected] of [["quiet", true], ["quiet-note", false]] as const) {
    const moved = adviceImportRows(id, await collectAdvices(id), "", null) as Awaited<ReturnType<typeof advice>>[];
    assert.deepEqual([(await adviceViews([await advice(id)]))[0]!.quiet, (await adviceViews(moved))[0]!.quiet], [expected, expected], id);
  }

  // ── ⑧ ──
  const alike = { ...question(), choices: [
    { label: "保持现状", sees: "页面照旧能用", loses: "草稿暂不显示" },
    { label: "保持现状", sees: "页面照旧能用", loses: "草稿暂不显示在首页", stop: true },
    { label: "重做页面", sees: "草稿也能看见", loses: "还要再等一会" },
  ] };
  const answers = [["alike", () => choose("alike", 2)], ["alike-card", () => tick("alike-card", [2])]] as const;
  for (const [id, act] of answers) {
    await waiting(id, false);
    await db.update(reviewAdvices).set({ question: alike }).where(eq(reviewAdvices.id, `${id}-a`));
    await deliverOwed(await advice(id));
    assert.equal((await act()).status, 200);
    await settle(id);
    assert.deepEqual([(await advice(id)).chosen, (await advice(id)).quiet, turnsOf(id).length], [2, true, 0], id);
  }
  const rejected = `${texts[2]}\n这个不行，接着改`;
  const quoted = `不要选「${texts[2]}」，我要继续修改。`;
  const free = [
    ["quoted-own", () => write("quoted-own", quoted), quoted],
    ["quoted-first", () => write("quoted-first", rejected), rejected],
    ["quoted-card", () => tick("quoted-card", [], rejected), rejected],
    ["quoted-two", () => tick("quoted-two", [1, 3]), `${texts[0]}\n${texts[2]}`],
    ["quoted-answer", () => post("/tasks/quoted-answer/answer", { answer: rejected }), rejected],
    ["quoted-same", () => post("/tasks/quoted-same/answer", { answer: texts[2] }), texts[2]!],
    ["quoted-typed", async () => { await enqueueMessage({ taskId: "quoted-typed", text: rejected }); flushPendingWhenTurnIdle("quoted-typed"); return { status: 200 }; }, rejected],
  ] as const;
  for (const [id, act, reply] of free) {
    await waiting(id); await arm(id);
    assert.equal((await act()).status, 200);
    await until(`${id} 起跑`, async () => turnsOf(id).length > 0);
    await settle(id);
    assert.deepEqual([(await advice(id)).chosen, (await advice(id)).userReply], [null, reply], id);
    assert.match(turnsOf(id)[0]!.prompt, /用户没有从选项里选，写的是/, id);
    assert.ok(!turnsOf(id)[0]!.prompt.includes("也就是到此为止"), id);
  }
  // 引导进正在跑的那一轮，也一样。
  await waiting("quoted-steer"); await clearQuestion("quoted-steer");
  const steering = (await beginDelivery((await enqueueMessage({ taskId: "quoted-steer", text: rejected })).id))!;
  await linkAdviceReply("quoted-steer", steering.id); await markSent(steering);
  assert.deepEqual([(await advice("quoted-steer")).status, (await advice("quoted-steer")).chosen, (await advice("quoted-steer")).userReply], ["decided", null, rejected]);
  // 答题卡上勾一项、下面补一句：算选了它，补的话也在。
  await waiting("card-note"); await arm("card-note");
  assert.equal((await tick("card-note", [3], "标题也改短")).status, 200);
  await settle("card-note");
  assert.deepEqual([(await advice("card-note")).chosen, (await advice("card-note")).userReply, (await advice("card-note")).quiet, await armed("card-note")], [3, `${texts[2]}\n标题也改短`, false, false]);
  assert.match(turnsOf("card-note")[0]!.prompt, /用户选了：先这样/);
  // 编号对不上题、没说是哪道题的，不收。
  await waiting("card-bad");
  const key = questionKey({ question: (await fx.task("card-bad")).question, questionOptions: texts });
  for (const picked of [[[4]], [[0]], [[1], [2]], [3], "3"]) assert.equal((await post("/tasks/card-bad/answer", { answer: texts[2], picked, questionKey: key })).status, 400, JSON.stringify(picked));
  assert.equal((await post("/tasks/card-bad/answer", { answer: texts[2], picked: [[3]] })).status, 400, "没说是哪道题");
  assert.equal((await advice("card-bad")).status, "awaiting_user");

  // ── ⑨ ──
  await dbClient.execute("DROP INDEX review_advices_running_idx");
  const old = (id: string, launchedAt: string | null, createdAt: string) => adviceValues({ id, taskId: "legacy", trigger: "manual", status: "running", epoch: 0, launchedAt, createdAt });
  await db.insert(reviewAdvices).values([old("ran", "2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z"), old("stuck", null, "2026-12-02T00:00:00.000Z"), old("stuck-2", null, "2026-12-03T00:00:00.000Z")]);
  await ensureReviewAdviceSchema(dbClient);
  assert.deepEqual((await advices("legacy")).map((item) => [item.id, item.status]), [["ran", "running"], ["stuck", "superseded"], ["stuck-2", "superseded"]], "留下真在跑的那一次");
  assert.ok((await advices("legacy"))[1]!.endedNote && (await advices("legacy"))[1]!.finishedAt);
  await assert.rejects(async () => db.insert(reviewAdvices).values(old("more", null, "2026-12-04T00:00:00.000Z")), /UNIQUE/i);
  // 更早的库没有记占位那几列：补上之后，摆着的那道照样答得了。
  await waiting("older");
  for (const column of ["asked_occupancy", "asked_at", "decision_message_id", "quiet"]) await dbClient.execute(`ALTER TABLE review_advices DROP COLUMN ${column}`);
  await ensureReviewAdviceSchema(dbClient);
  assert.equal((await choose("older", 1)).status, 200);
  await settle("older");

  const listed = await fx.app.request("/review-advices?limit=1.5");
  assert.equal(listed.status, 200);
  assert.equal(((await listed.json()) as { advices: unknown[] }).advices.length, 1);
} catch (error) {
  failure = error;
}
await fx.finish(failure, "review advice decision ok");
