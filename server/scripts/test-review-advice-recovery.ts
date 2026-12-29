// 顾问（src/advice/）那几笔「接下来要办的事」断在半路、或者撞上别的操作时（走真的派发链，advice-fixture.ts）。
//
//   ① 选择题摆出去之后任务又提了新问题：旧选项答不到新问题上；提问被撤掉时照样选得了；
//   ② 裁定已经落库、修复还没发就断了：重启补发一次，不要用户重裁；裁成「不用改了」的只收尾；发不出去的说清原因；
//   ③ 顾问看过驳回、让接着改的那一轮：执行者能拒绝顾问的做法，写清依据后继续修；
//   ④ 顾问误调驳回工具：拒掉，不多出一次没人去起的询问；库里同一条任务也只容得下一次进行中的询问；
//   ⑤ 选择题写库失败：还欠着、期间不许开修，写得进了自己补上；定下来之前「按意见修复」一直挡着。
import assert from "node:assert/strict";
import { and, eq, sql } from "drizzle-orm";
import { adviceChoiceText, adviceQuestionText } from "@navi/shared/review-advice";
import * as fx from "./advice-fixture.js";

let failure: unknown = null;
try {
  const { reconcileAdvices } = await import("../src/advice/run.js");
  const { adviceHolds, adviceValues } = await import("../src/advice/store.js");
  const { submittedAdviceOf } = await import("../src/advice/input.js");
  const { setTaskQuestion } = await import("../src/task-question.js");
  const { db, tasks, freeReviewRounds, freeReviewRuns, reviewAdvices, settle, seed, review, turnsOf, advices, paper, question, post, timeline } = fx;

  const twice = [{ findings: ["成品里混进了别的任务的文件"] }, { findings: ["成品里还是混进了别的任务的文件"], recurs: { "1": "1.1.1" } }];
  const submit = (body: Record<string, unknown>) => async (turn: fx.Turn) => {
    const said = await turn.call("/free-workflow/advice/submit", body);
    assert.equal(said.status, 200, JSON.stringify(said.body));
  };
  const requirement = paper({ conclusion: "requirement", sites: [], question: question() });
  const choose = (id: string, adviceId: string, body: unknown) => post(`/tasks/${id}/free-workflow/advice/${adviceId}/choose`, body);
  const who = (id: string) => turnsOf(id).map((turn) => turn.who);
  const until = async (what: string, ready: () => Promise<boolean>) => {
    for (let i = 0; i < 400; i++) { if (await ready()) return; await new Promise((resolve) => setTimeout(resolve, 25)); }
    throw new Error(`等不到：${what}`);
  };

  await fx.useAdvisor(true);

  // ── ① ──
  for (const id of ["q-new", "q-gone"]) {
    await seed(id, { reviews: [...twice, "pass"], advisor: submit(requirement) });
    await review(id); await settle(id);
  }
  const old = (await advices("q-new"))[0]!;
  await setTaskQuestion({ taskId: "q-new", waitOrigin: "ordinary", question: "要删除哪些成品？", options: ["都保留", "删掉草稿"] });
  const wrong = await choose("q-new", old.id, { choice: 1 });
  assert.deepEqual([wrong.status, wrong.body.stale], [409, true], "旧选项过期");
  assert.equal((await fx.task("q-new")).question, "要删除哪些成品？", "新问题原样等着");
  assert.equal((await advices("q-new"))[0]!.status, "superseded");
  // 同样的题面再问一次也是另一次：旧记录不会跟着复活。
  await setTaskQuestion({ taskId: "q-new", waitOrigin: "ordinary", question: adviceQuestionText(old.question!), options: old.question!.choices.map(adviceChoiceText) });
  assert.equal((await choose("q-new", old.id, { choice: 1 })).status, 409);
  assert.equal(turnsOf("q-new", "executor").length, 1);

  const gone = (await advices("q-gone"))[0]!;
  await db.update(tasks).set({ question: null, questionOptions: null }).where(eq(tasks.id, "q-gone"));
  const blocked = await post("/tasks/q-gone/free-workflow/review/repair", {});
  assert.equal(blocked.status, 409); assert.match(blocked.body.error, /先选一个/, "没定下来之前不按报告开修");
  assert.equal((await choose("q-gone", gone.id, { choice: 1 })).status, 200);
  await settle("q-gone");
  assert.deepEqual([(await advices("q-gone"))[0]!.status, (await advices("q-gone"))[0]!.chosen], ["decided", 1]);
  assert.ok(turnsOf("q-gone", "executor")[1]!.prompt.includes(adviceChoiceText(question().choices[0]!)));

  // ── ② ──
  await fx.useAdvisor(false);
  const said = submittedAdviceOf(paper({ conclusion: "wrong_approach", sites: [], alternative: "先登记再写文件" }), { dispute: true, canDefer: false });
  const crashed = async (id: string, resolution: "upheld" | "withdrawn", reviews: fx.Script["reviews"]) => {
    await seed(id, { reviews, executor: async (turn, nth) => {
      if (nth === 1) assert.equal((await turn.call("/free-workflow/review/dispute", { reason: "只在单线程里跑", summary: "这一条我认为不成立。" })).status, 200);
    } });
    await review(id); await settle(id);
    const run = (await db.select().from(freeReviewRuns).where(eq(freeReviewRuns.taskId, id)))[0]!;
    await db.update(freeReviewRounds).set({ disputeResolution: resolution, disputeRuledBy: "advisor", disputeResolvedAt: new Date().toISOString() })
      .where(and(eq(freeReviewRounds.runId, run.id), eq(freeReviewRounds.round, 1)));
    await db.insert(reviewAdvices).values(adviceValues({
      taskId: id, trigger: "dispute", status: "decided", decidedBy: "advisor", agentType: "opencode", runId: run.id, round: 1, ...said,
      epoch: 0, resumeEpoch: (await fx.task(id)).directionEpoch, launchedAt: new Date().toISOString(),
    }));
    return run;
  };
  await crashed("c-up", "upheld", [twice[0]!]);
  await crashed("c-down", "withdrawn", [twice[0]!]);
  const moved = await crashed("c-stale", "upheld", [twice[0]!]);
  await db.update(freeReviewRounds).set({ reviewedFingerprint: "别的版本", disputedFingerprint: null }).where(eq(freeReviewRounds.runId, moved.id));
  await reconcileAdvices();
  for (const id of ["c-up", "c-down", "c-stale"]) await settle(id);
  await reconcileAdvices();
  for (const id of ["c-up", "c-down", "c-stale"]) await settle(id);
  assert.deepEqual(who("c-up"), ["reviewer", "executor", "executor"], "修复补发一次，也只一次");
  assert.match(turnsOf("c-up", "executor")[1]!.prompt, /先登记再写文件/);
  assert.doesNotMatch(timeline("c-up"), /修复没能自动开始/);
  assert.deepEqual([(await advices("c-up"))[0]!.decidedBy, await adviceHolds("c-up")], ["advisor", false]);
  assert.deepEqual([who("c-down").length, (await advices("c-down"))[0]!.resumeEpoch, (await advices("c-down"))[0]!.decidedBy], [2, null, "advisor"], "不用改了：只收尾");
  assert.deepEqual([who("c-stale").length, await adviceHolds("c-stale")], [2, false]);
  assert.match(timeline("c-stale"), /修复没能自动开始：.*再派一轮审查/);
  for (const id of ["c-up", "c-down", "c-stale"]) assert.doesNotMatch(timeline(id), /判断没能生效/, `${id}：已经裁过，不叫用户再裁`);

  // ── ③ ──
  await fx.useAdvisor(true);
  await seed("s", {
    reviews: [twice[0]!, "pass"], advisor: submit(paper({ conclusion: "wrong_approach", sites: [], alternative: "先登记再写文件" })),
    executor: async (turn, nth) => {
      if (nth === 1) return void await turn.call("/free-workflow/review/dispute", { reason: "只在单线程里跑", summary: "这一条我认为不成立。" });
      assert.ok(turn.prompt.includes("respond_advice") && turn.prompt.includes("不能再调 dispute_review"), "说清还能怎么不同意");
      const told = await turn.call("/free-workflow/advice/respond", { adviceId: turn.prompt.match(/adviceId="([^"]+)"/)![1], stance: "reject", summary: "先登记会漏掉失败的那些。", reason: "写失败时登记已经在了", plan: "写完再登记" });
      assert.equal(told.status, 200, JSON.stringify(told.body));
    },
  });
  await review("s"); await settle("s");
  assert.deepEqual(who("s"), ["reviewer", "executor", "advisor", "executor", "reviewer"], "拒绝之后照常修完、照常复审");
  assert.deepEqual([(await advices("s"))[0]!.stance, (await advices("s"))[0]!.stancePlan], ["reject", "写完再登记"]);

  // ── ④ ──
  await seed("m", { reviews: [twice[0]!, { findings: ["另一件事"] }], advisor: async (turn) => {
    const misused = await turn.call("/free-workflow/review/dispute", { reason: "我觉得方向不对", summary: "方向不对。" });
    assert.equal(misused.status, 409); assert.match(misused.body.error, /不是执行者的回合/);
  } });
  await review("m", 1); await settle("m");
  assert.equal((await post("/tasks/m/free-workflow/advice", {})).status, 202);
  await settle("m");
  assert.deepEqual((await advices("m")).map((row) => [row.trigger, row.status]), [["manual", "failed"]], "只有这一次，收得掉");
  const running = () => adviceValues({ taskId: "m", trigger: "manual", status: "running", epoch: 0, agentType: "opencode" });
  await db.insert(reviewAdvices).values(running());
  await assert.rejects(async () => db.insert(reviewAdvices).values(running()), /UNIQUE/i, "同一条任务只容得下一次进行中的询问");

  // ── ⑤ ──
  await seed("w", { reviews: [...twice, "pass"], advisor: submit(requirement) });
  await db.run(sql.raw(`CREATE TRIGGER no_question BEFORE UPDATE OF question ON tasks WHEN NEW.id = 'w' AND NEW.question IS NOT NULL
    BEGIN SELECT RAISE(ABORT, '写不进去'); END`));
  await review("w");
  await until("顾问给出判断", async () => (await advices("w"))[0]?.status === "awaiting_user");
  await new Promise((resolve) => setTimeout(resolve, 200));
  const stuck = (await advices("w"))[0]!;
  assert.deepEqual([(await fx.task("w")).question, await adviceHolds("w")], [null, true], "没摆出去：还欠着");
  assert.equal((await post("/tasks/w/free-workflow/review/repair", {})).status, 409, "期间不许绕过去开修");
  const early = await choose("w", stuck.id, { choice: 1 });
  assert.equal(early.status, 409); assert.match(early.body.error, /稍等/);
  await db.run(sql.raw("DROP TRIGGER no_question"));
  await until("题自己补上", async () => !!(await fx.task("w")).question);
  assert.equal(await adviceHolds("w"), false);
  assert.equal((await choose("w", stuck.id, { choice: 1 })).status, 200);
  await settle("w");
  assert.equal((await advices("w"))[0]!.chosen, 1);

  // 还没摆出去任务就换了方向：收掉，不留一道没人看得见的题。
  await seed("w-old", { reviews: [] });
  await db.insert(reviewAdvices).values(adviceValues({ taskId: "w-old", trigger: "manual", status: "awaiting_user", agentType: "opencode", epoch: 0, resumeEpoch: -1, question: question() }));
  await reconcileAdvices();
  assert.deepEqual([(await advices("w-old"))[0]!.status, (await fx.task("w-old")).question], ["superseded", null]);
  assert.throws(() => submittedAdviceOf(paper({ userImpact: undefined }), { dispute: false, canDefer: false }), /userImpact/, "没写有没有区别，不当成没有区别");
} catch (error) {
  failure = error;
}
await fx.finish(failure, "review advice recovery ok");
