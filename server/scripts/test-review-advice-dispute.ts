// 顾问（src/advice/）的另外几个入口，走真的派发链（advice-fixture.ts）。
//
//   ① 执行者驳回：纯技术的由顾问定、直接往下走，用户能推翻；用起来有区别的摆给用户选；没设顾问 / 没问成照旧等用户；
//   ② 手动请：没设顾问、任务在跑、已经在问时说清为什么不行；定下来的派给执行者，用户能推翻并说要怎么做；
//   ③ 服务重启：没起跑的补起、交过卷又自己跑完的照卷子办（停没停说不清的见 test-review-advice-stop.ts）、没交的按没问成收、欠着的那一笔补办、任务已经换方向的作废；
//   ④ 接力：结论、表态、选择都带过去；正在问的那一次收成没问成；执行器主键和欠着的那一笔不带；
//   ⑤ 卷子校验：各结论的必填项、选项的字数和推荐、看驳回时的几条。
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { adviceChoiceText } from "@navi/shared/review-advice";
import * as fx from "./advice-fixture.js";

let failure: unknown = null;
try {
  const { reconcileAdvices } = await import("../src/advice/run.js");
  const { adviceValues } = await import("../src/advice/store.js");
  const { collectAdvices, adviceImportRows } = await import("../src/advice/handoff.js");
  const { submittedAdviceOf, AdviceRejection } = await import("../src/advice/input.js");
  const { recurredQuestion } = await import("../src/advice/breaker.js");
  const { checkAdviceQuestion } = await import("../src/choice-question-check.js");
  const { db, freeReviewRounds, freeReviewRuns, reviewAdvices, sessions, settle, seed, review, turnsOf, advices, paper, question, post } = fx;

  const one = { findings: ["成品里混进了别的任务的文件"] };
  const disputing = async (turn: fx.Turn, nth: number) => {
    if (nth !== 1) return;
    const said = await turn.call("/free-workflow/review/dispute", { reason: "那段代码只在单线程里跑", summary: "这一条我认为不成立。" });
    assert.equal(said.status, 200, JSON.stringify(said.body));
  };
  const submit = (body: Record<string, unknown>) => async (turn: fx.Turn) => {
    const said = await turn.call("/free-workflow/advice/submit", body);
    assert.equal(said.status, 200, JSON.stringify(said.body));
  };
  const roundOf = async (id: string) => {
    const run = (await db.select().from(freeReviewRuns).where(eq(freeReviewRuns.taskId, id)))[0]!;
    return (await db.select().from(freeReviewRounds).where(and(eq(freeReviewRounds.runId, run.id), eq(freeReviewRounds.round, 1))))[0]!;
  };

  const { settledRulingsOf } = await import("../src/free-review-settled.js");
  const { disputesForUser } = await import("../src/free-review-dispute.js");
  const waits = async (id: string) => (await disputesForUser(id)).length > 0;

  // ── ① 没设顾问：照旧停下来等用户 ──
  await seed("d-none", { reviews: [one], executor: disputing });
  await review("d-none"); await settle("d-none");
  assert.deepEqual(turnsOf("d-none").map((turn) => turn.who), ["reviewer", "executor"]);
  assert.equal((await roundOf("d-none")).disputeResolution, null);
  assert.equal(await waits("d-none"), true, "等你裁定");
  assert.match((await post("/tasks/d-none/free-workflow/advice", {})).body.error, /还没有设顾问/);

  await fx.useAdvisor(true);

  // 意见不成立：顾问定，链到此为止；用户推翻成「照意见改」，执行者接着改。
  await seed("d-no", { reviews: [one, "pass"], executor: disputing, advisor: submit(paper({ conclusion: "unfounded", sites: [], summary: "执行者说得对，那段代码不会同时跑。" })) });
  await review("d-no"); await settle("d-no");
  assert.deepEqual(turnsOf("d-no").map((turn) => turn.who), ["reviewer", "executor", "advisor"], "不成立：不用再改");
  assert.deepEqual([(await roundOf("d-no")).disputeResolution, (await roundOf("d-no")).disputeRuledBy], ["withdrawn", "advisor"]);
  assert.equal(await waits("d-no"), false, "不再等用户");
  const noAdvice = (await advices("d-no"))[0]!;
  assert.deepEqual([noAdvice.trigger, noAdvice.status, noAdvice.decidedBy], ["dispute", "decided", "advisor"]);
  assert.match(turnsOf("d-no", "advisor")[0]!.prompt, /unfounded/, "看驳回时多一种结论");
  assert.deepEqual(await settledRulingsOf("d-no", { runId: "next", round: 1 }), [], "不冒充用户的裁定讲给下一位审查者");
  const overturn = (id: string, adviceId: string, body: unknown) => post(`/tasks/${id}/free-workflow/advice/${adviceId}/overturn`, body);
  assert.equal((await overturn("d-no", noAdvice.id, {})).status, 409, "推翻裁定要说改成哪一档");
  assert.match((await overturn("d-no", noAdvice.id, { resolution: "withdrawn" })).body.error, /一样/);
  const over = await overturn("d-no", noAdvice.id, { resolution: "upheld", note: "还是改掉吧" });
  assert.equal(over.status, 200, JSON.stringify(over.body));
  await settle("d-no");
  assert.deepEqual([(await roundOf("d-no")).disputeResolution, (await roundOf("d-no")).disputeRuledBy], ["upheld", "user"]);
  assert.match(turnsOf("d-no", "executor")[1]!.prompt, /还是改掉吧/);
  assert.ok((await advices("d-no"))[0]!.overturnedAt);
  assert.equal((await overturn("d-no", noAdvice.id, { resolution: "withdrawn" })).status, 409, "只推翻一次");

  // 意见成立：顾问定，执行者接着改，措辞不冒充用户。
  await seed("d-yes", { reviews: [one, "pass"], executor: disputing, advisor: submit(paper({ conclusion: "wrong_approach", sites: [], alternative: "先登记再写文件" })) });
  await review("d-yes"); await settle("d-yes");
  assert.deepEqual(turnsOf("d-yes").map((turn) => turn.who), ["reviewer", "executor", "advisor", "executor", "reviewer"], "成立：直接接着改、接着审");
  assert.deepEqual([(await roundOf("d-yes")).disputeResolution, (await roundOf("d-yes")).disputeRuledBy], ["upheld", "advisor"]);
  const ruled = turnsOf("d-yes", "executor")[1]!.prompt;
  assert.ok(ruled.includes("顾问") && ruled.includes("先登记再写文件") && !ruled.includes("用户已经裁定") && ruled.includes("自动复审。"), `交接说清是顾问定的：${ruled.slice(0, 400)}`);

  // 用起来有区别：停下来给用户选；选项各自对应一档裁定。
  const ruling = question();
  Object.assign(ruling.choices[0]!, { resolution: "upheld" });
  Object.assign(ruling.choices[1]!, { resolution: "upheld" });
  Object.assign(ruling.choices[2]!, { resolution: "withdrawn", stop: undefined });
  await seed("d-ask", { reviews: [one, "pass"], executor: disputing, advisor: submit(paper({ conclusion: "requirement", sites: [], question: ruling })) });
  await review("d-ask"); await settle("d-ask");
  assert.deepEqual(turnsOf("d-ask").map((turn) => turn.who), ["reviewer", "executor", "advisor"]);
  assert.equal((await fx.task("d-ask")).question, null, "驳回走裁定，不另挂一道提问");
  assert.equal(await waits("d-ask"), true, "还在等用户裁");
  const askId = (await advices("d-ask"))[0]!.id;
  assert.equal((await post(`/tasks/d-ask/free-workflow/advice/${askId}/choose`, { choice: 9 })).status, 400);
  assert.equal((await post(`/tasks/d-ask/free-workflow/advice/${askId}/choose`, { choice: null, note: "都不要" })).status, 400, "看驳回的自己写走裁定");
  assert.equal((await post(`/tasks/d-ask/free-workflow/advice/${askId}/choose`, { choice: 2, note: "慢点没关系" })).status, 200);
  await settle("d-ask");
  assert.deepEqual([(await roundOf("d-ask")).disputeResolution, (await roundOf("d-ask")).disputeRuledBy], ["upheld", "user"]);
  const picked = (await advices("d-ask"))[0]!;
  assert.deepEqual([picked.status, picked.decidedBy, picked.chosen, picked.userReply], ["decided", "user", 2, "慢点没关系"], "两个选项同一档裁定，记的是他真点的那个");
  assert.match(turnsOf("d-ask", "executor")[1]!.prompt, /继续把每一份都认准/, "执行者拿到选的是什么");

  // 用户没点选项、用现有的裁定按钮裁：那次顾问记录一起收掉。
  await seed("d-old", { reviews: [one], executor: disputing, advisor: submit(paper({ conclusion: "requirement", sites: [], question: ruling })) });
  await review("d-old"); await settle("d-old");
  assert.equal((await post("/tasks/d-old/free-workflow/review/dispute/resolution", { resolution: "withdrawn", target: { runId: (await roundOf("d-old")).runId, round: 1 } })).status, 200);
  await settle("d-old");
  assert.equal((await settledRulingsOf("d-old", { runId: "next", round: 1 })).length, 1, "用户自己裁的照旧带给审查者");
  assert.deepEqual([(await advices("d-old"))[0]!.status, (await advices("d-old"))[0]!.chosen], ["decided", 3]);

  // 顾问判断不了 / 没交卷：退回用户裁定，说清为什么。
  await seed("d-unsure", { reviews: [one], executor: disputing, advisor: submit(paper({ conclusion: "undecided", sites: [] })) });
  await seed("d-fail", { reviews: [one], executor: disputing, advisor: async () => {} });
  for (const id of ["d-unsure", "d-fail"]) {
    await review(id); await settle(id);
    assert.equal((await roundOf(id)).disputeResolution, null);
    assert.equal(await waits(id), true, `${id}：等用户裁定`);
    assert.match(fx.timeline(id), /现在由你裁定/);
    assert.ok(fx.timeline(id).includes(`"kind":"review.dispute","round":1,"runId":"${(await roundOf(id)).runId}","adviceId":"${(await advices(id))[0]!.id}"`), "请你裁的那句带着是哪一次顾问");
  }

  // ── ② 手动请 ──
  let hang = () => {};
  await seed("m", { reviews: ["pass"], advisor: async (turn, nth) => {
    if (nth === 1) await new Promise<void>((resolve) => { hang = resolve; });
    await submit(paper({ conclusion: "wrong_approach", sites: [], alternative: "只列点名的成品" }))(turn);
  } });
  await review("m"); await settle("m");
  assert.equal(turnsOf("m", "advisor").length, 0, "审查通过不会自己去问");
  const requested = await post("/tasks/m/free-workflow/advice", { note: "看着还是不对劲" });
  assert.equal(requested.status, 202, JSON.stringify(requested.body));
  assert.equal(requested.body.state.advices.length, 1);
  assert.equal((await post("/tasks/m/free-workflow/advice", {})).status, 409, "已经在问");
  for (let i = 0; i < 200 && !turnsOf("m", "advisor").length; i++) await new Promise((resolve) => setTimeout(resolve, 25));
  hang();
  await settle("m");
  assert.deepEqual(turnsOf("m").map((turn) => turn.who), ["reviewer", "advisor", "executor"], "定下来就派给执行者");
  assert.match(turnsOf("m", "executor")[0]!.prompt, /只列点名的成品/);
  const manual = (await advices("m"))[0]!;
  // 会话里说的话按会话归到这一次；旁注上两样身份都写着。
  assert.deepEqual((await db.select({ id: sessions.id }).from(sessions).where(and(eq(sessions.taskId, "m"), eq(sessions.role, "advisor")))).map((row) => row.id), [manual.sessionId]);
  assert.ok(fx.timeline("m").includes(`"adviceId":"${manual.id}","advisorSession":"${manual.sessionId}"`), "旁注带着是哪一次、哪条会话");
  // 能不能推翻看这个决定还作不作数：后来那次没问成的取代不了它，后来另有决定才取代。
  const later = adviceValues({ id: "m-later", taskId: "m", trigger: "manual", status: "failed", epoch: 0, endedNote: "起不来", createdAt: new Date(Date.now() + 1_000).toISOString() });
  await db.insert(reviewAdvices).values(later);
  const standing = async () => (await fx.state("m")).advices!.map((item) => item.overturnable);
  assert.deepEqual(await standing(), [true, false], "没问成的那次之后，原来定的照样能推翻");
  await db.update(reviewAdvices).set({ status: "decided", decidedBy: "user" }).where(eq(reviewAdvices.id, "m-later"));
  assert.deepEqual(await standing(), [false, false]);
  assert.match((await overturn("m", manual.id, { note: "两种都列出来" })).body.error, /不作数/, "接口跟界面同一个口径");
  await db.update(reviewAdvices).set({ status: "failed", decidedBy: null }).where(eq(reviewAdvices.id, "m-later"));
  assert.deepEqual([manual.trigger, manual.userNote, manual.decidedBy], ["manual", "看着还是不对劲", "advisor"]);
  assert.equal((await overturn("m", manual.id, {})).status, 409, "要说清希望怎么做");
  assert.equal((await overturn("m", manual.id, { note: "两种都列出来" })).status, 200);
  await settle("m");
  assert.match(turnsOf("m", "executor")[1]!.prompt, /两种都列出来/);

  // ── ③ 重启对账 ──
  const put = async (id: string, patch: Partial<typeof reviewAdvices.$inferInsert>) => {
    await seed(id, { reviews: [], advisor: submit(paper({ conclusion: "undecided", sites: [] })) });
    const row = adviceValues({ taskId: id, trigger: "manual", status: "running", epoch: (await fx.task(id)).directionEpoch, agentType: "opencode", ...patch });
    await db.insert(reviewAdvices).values(row);
  };
  const launchedAt = new Date().toISOString();
  const said = submittedAdviceOf(paper({ conclusion: "wrong_approach", sites: [], alternative: "换个做法" }), { dispute: false, canDefer: false });
  await put("r-fresh", {});
  await put("r-lost", { launchedAt });
  await put("r-said", { launchedAt, sessionId: "r-said-advisor", ...said });
  await db.insert(sessions).values({ id: "r-said-advisor", taskId: "r-said", role: "advisor", agentType: "opencode", executor: "opencode", startedAt: launchedAt, endedAt: launchedAt });
  await put("r-owed", { launchedAt, ...said, status: "decided", decidedBy: "advisor", resumeEpoch: 0 });
  await put("r-old", { launchedAt, ...said, status: "decided", decidedBy: "advisor", resumeEpoch: -1 });
  await put("r-moved", { launchedAt, epoch: -5 });
  // 老版本没问成也欠着一笔修复。
  await put("r-failed", { trigger: "breaker", launchedAt, status: "failed", endedNote: "没有交卷", repairAfter: true, epoch: -3, resumeEpoch: 0 });
  await reconcileAdvices();
  for (const id of ["r-failed", "r-fresh", "r-lost", "r-said", "r-owed", "r-old", "r-moved"]) await settle(id);
  const after = async (id: string) => [(await advices(id))[0]!.status, turnsOf(id).map((turn) => turn.who).join()];
  assert.deepEqual(await after("r-fresh"), ["decided", "advisor"], "没起跑的补起");
  assert.deepEqual(await after("r-lost"), ["failed", ""], "回合没了、没交卷：没问成");
  assert.deepEqual(await after("r-said"), ["decided", "executor"], "交过卷、自己跑完的：照卷子办");
  assert.deepEqual(await after("r-owed"), ["decided", "executor"], "欠着的那一笔补办");
  assert.deepEqual(await after("r-old"), ["decided", ""], "任务起过别的回合：不补办");
  assert.deepEqual(await after("r-failed"), ["failed", ""], "没问成的那一笔不补修复，停下来等用户");
  assert.deepEqual([(await advices("r-failed"))[0]!.resumeEpoch, (await fx.state("r-failed")).advices![0]!.retryable], [null, true]);
  assert.match(fx.timeline("r-failed"), /修复没能自动开始：顾问没有给出判断。要接着改就点「按意见修复」/);
  assert.deepEqual(await after("r-moved"), ["superseded", ""], "任务换了方向：作废");

  // ── ④ 接力 ──
  const packed = await collectAdvices("d-ask");
  assert.ok(!("executorId" in packed[0]!) && !("resumeEpoch" in packed[0]!), "源机本地的主键和欠着的那一笔不带");
  const [landed] = adviceImportRows("elsewhere", JSON.parse(JSON.stringify(packed)), launchedAt);
  assert.deepEqual([landed!.taskId, landed!.status, landed!.chosen, landed!.question?.choices.length], ["elsewhere", "decided", 2, 3]);
  const [midway] = adviceImportRows("elsewhere", [{ ...packed[0]!, status: "running" }], launchedAt);
  assert.equal(midway!.status, "failed"); assert.match(midway!.endedNote!, /留在原机上/);
  assert.deepEqual(adviceImportRows("elsewhere", undefined, launchedAt), [], "老版本的包里没有这一段");

  // ── ⑤ 卷子校验 ──
  const problems = (patch: Record<string, unknown>, context = { dispute: false, canDefer: false }) => {
    try { submittedAdviceOf(paper(patch), context); return ""; } catch (error) {
      assert.ok(error instanceof AdviceRejection, String(error));
      return error.problems.join("\n");
    }
  };
  assert.equal(problems({}), "");
  assert.equal(submittedAdviceOf(paper({ conclusion: "requirement", sites: [], question: ruling }), { dispute: false, canDefer: false }).question!.choices[0]!.resolution,
    undefined, "不是看驳回时，选项不带裁定档");
  assert.equal(adviceChoiceText({ label: "先这样。", sees: "和现在一样。", loses: "偶尔会认错。" }), "先这样。你会看到：和现在一样；你会失去：偶尔会认错", "每段自带的句号不叠");
  assert.match(problems({ need: "" }), /need/, "先答需求");
  assert.match(problems({ unrequested: " " }), /unrequested/);
  assert.match(problems({ dissolve: "" }), /dissolve/);
  assert.match(problems({ conclusion: "wrong_approach", sites: [] }), /alternative/);
  assert.match(problems({ conclusion: "unfounded", sites: [] }), /unfounded/, "只有看驳回时才有这一种");
  assert.match(problems({ userImpact: ["effect"] }), /question/);
  const choice = (index: number, patch: Record<string, unknown>) => {
    const made = question(); Object.assign(made.choices[index]!, patch);
    return problems({ conclusion: "requirement", sites: [], question: made });
  };
  assert.match(choice(0, { loses: "" }), /你会失去什么/);
  assert.match(choice(0, { sees: "判法更严谨" }), /感觉不到/);
  assert.match(choice(1, { sees: "看".repeat(71) }), /70/);
  assert.match(choice(1, { sees: question().choices[0]!.sees, loses: question().choices[0]!.loses }), /一样|区别/, "两个选项用起来一样");
  assert.match(problems({ conclusion: "requirement", sites: [], question: { ...question(), recommended: 7 } }), /推荐项/);
  assert.match(problems({ conclusion: "requirement", sites: [], question: { ...question(), recommendReason: "" } }), /推荐理由/);
  assert.deepEqual(checkAdviceQuestion(recurredQuestion({ previous: (await advices("d-no"))[0]!, phenomena: [] })), []);
} catch (error) {
  failure = error;
}
await fx.finish(failure, "review advice dispute ok");
