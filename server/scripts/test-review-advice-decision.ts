// 用户对顾问那道题的决定（src/advice/asked.ts）：话收下和「他已经定了」是同一笔，所以一道题只定得下一次。
//
//   ① 话已经收下、执行者还没起跑：再选一次、再答一次都落空，待发送里只有一句；
//   ② 提问已经被撤掉：同时点两个选项只有一个算数；还没发出去就撤回的，题回去等他重新选；
//   ③ 直接打的一句：执行者确实收下才算数；当场引导进去的也算，来龙去脉下一轮补上；跑着的时候才定的不会被这一轮销掉；
//   ④ 排了一阵才摆的题：换了方向、或者已经有别的问题，就不盖上去；顾问的裁定也不落到换过方向的任务上；
//   ⑤ 推翻顾问：连点两下只算一次，话也只有一句；
//   ⑥ 旧库里同一条任务的两次「进行中」能升级；记录条数给小数不报错。
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { adviceChoiceText, adviceQuestionText } from "@navi/shared/review-advice";
import * as fx from "./advice-fixture.js";

let failure: unknown = null;
try {
  const { deliverOwed } = await import("../src/advice/decide.js");
  const { noteSteeredReply, noteUserTurn } = await import("../src/advice/answer.js");
  const { submittedAdviceOf } = await import("../src/advice/input.js");
  const { adviceById, adviceValues } = await import("../src/advice/store.js");
  const { dbClient } = await import("../src/db/index.js");
  const { ensureReviewAdviceSchema } = await import("../src/db/schema-review-advice.js");
  const { cancelPendingMessage } = await import("../src/pending-cancel.js");
  const { enqueueMessage, flushPendingWhenTurnIdle } = await import("../src/pending-messages.js");
  const { claimOwnTurn, releaseTurn } = await import("../src/runs.js");
  const { acceptUserTurn } = await import("../src/task-question-supersede.js");
  const { setTaskQuestion } = await import("../src/task-question.js");
  const { db, tasks, freeReviewRounds, freeReviewRuns, reviewAdvices, scheduledMessages, settle, seed, review, turnsOf, advices, paper, question, post, timeline } = fx;

  const texts = question().choices.map(adviceChoiceText);
  const choose = (id: string, choice: number) => post(`/tasks/${id}/free-workflow/advice/${id}-a/choose`, { choice });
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

  // ── ③ ──
  await waiting("typed");
  const asked = await fx.task("typed");
  const turn = await noteUserTurn(asked, "那就别管草稿了", { fromUser: true, superseded: true });
  assert.match(turn.note, /写的是：那就别管草稿了/);
  assert.equal((await advice("typed")).status, "awaiting_user", "还没收下（可能被拒收）：题照样等着");
  await acceptUserTurn(asked, "typed", turn.decide);
  assert.deepEqual([(await advice("typed")).status, (await advice("typed")).userReply, (await fx.task("typed")).question], ["decided", "那就别管草稿了", null]);
  await waiting("typed-late");
  const before = await fx.task("typed-late");
  const late = await noteUserTurn(before, "那就别管草稿了", { fromUser: true, superseded: true });
  assert.equal((await choose("typed-late", 1)).status, 200);
  await acceptUserTurn(before, "typed-late", late.decide);
  assert.equal((await advice("typed-late")).chosen, 1, "先收下的那一句算数，迟到的不改它");
  await settle("typed-late");
  await waiting("typed-run");
  await said("typed-run", "那就别管草稿了");
  assert.deepEqual([(await advice("typed-run")).userReply, (await advice("typed-run")).briefPending, (await fx.task("typed-run")).question], ["那就别管草稿了", false, null]);

  await waiting("steered");
  await clearQuestion("steered");
  await noteSteeredReply("steered", "都别列了");
  assert.equal((await advice("steered")).status, "decided");
  await said("steered", "接着干");
  assert.match(turnsOf("steered")[0]!.prompt, /用户先前被问到下面这件事，已经定了，原话是：都别列了/);
  assert.equal((await advice("steered")).briefPending, false);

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
  assert.equal((await messages("over")).length, 1);
  assert.ok((await messages("over"))[0]!.text.includes((await advice("over")).overturnNote!));

  // ── ⑥ ──
  await dbClient.execute("DROP INDEX review_advices_running_idx");
  const old = (id: string, launchedAt: string | null, createdAt: string) => adviceValues({ id, taskId: "legacy", trigger: "manual", status: "running", epoch: 0, launchedAt, createdAt });
  await db.insert(reviewAdvices).values([old("ran", "2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z"), old("stuck", null, "2026-12-02T00:00:00.000Z"), old("stuck-2", null, "2026-12-03T00:00:00.000Z")]);
  await ensureReviewAdviceSchema(dbClient);
  assert.deepEqual((await advices("legacy")).map((item) => [item.id, item.status]), [["ran", "running"], ["stuck", "superseded"], ["stuck-2", "superseded"]], "留下真在跑的那一次");
  assert.ok((await advices("legacy"))[1]!.endedNote && (await advices("legacy"))[1]!.finishedAt);
  await assert.rejects(async () => db.insert(reviewAdvices).values(old("more", null, "2026-12-04T00:00:00.000Z")), /UNIQUE/i);
  const listed = await fx.app.request("/review-advices?limit=1.5");
  assert.equal(listed.status, 200);
  assert.equal(((await listed.json()) as { advices: unknown[] }).advices.length, 1);
} catch (error) {
  failure = error;
}
await fx.finish(failure, "review advice decision ok");
