// 顾问（src/advice/）：同类问题熔断时先判断方向再修。走真的派发链，只换掉外部 CLI（advice-fixture.ts）。
//
//   ① 没设顾问：熔断轮照旧直接发修复，交接逐字节就是原来那一份，一条顾问记录都没有；
//   ② 首次熔断问一次、修复在它之后才发、带着结论；执行者拒绝后继续修；再熔断不再问，停下来找用户，题里带着
//      顾问的建议、执行者的表态和这次还在的问题；用户选完执行者接着干，下一轮审查的结果查得到；
//   ③ 五种结论各自的去向；
//   ④ 没交卷 / 崩了 / 超时 / 被停：都不自动开修，写明真实原因，算「等你决定」；再请一次接着原来那一次问，问出来照样
//      往下修，上次写的话接着用；也可以点「按意见修复」，之后又熔断还会再问（被停的也一样）；停下以后另约的审查照旧算在走；
//   ⑤ 自动复审次数用完时也问，但不越过用户定的次数自己开修；点「按意见修复」时带上。
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { adviceChoiceText, adviceQuestionText } from "@navi/shared/review-advice";
import * as fx from "./advice-fixture.js";

const twice = [{ findings: ["成品里混进了别的任务的文件"] }, { findings: ["成品里还是混进了别的任务的文件"], recurs: { "1": "1.1.1" } }];
let failure: unknown = null;
try {
  const { freeRepairPrompt } = await import("../src/free-review-prompts.js");
  const { expireAdvice } = await import("../src/advice/run.js");
  const { completionAdviceBlock } = await import("../src/advice/answer.js");
  const { checkAdviceQuestion } = await import("../src/choice-question-check.js");
  const { stopTask } = await import("../src/runs.js");
  const { db, tasks, freeReviewRuns, reviewAdvices, settle, seed, review, turnsOf, advices, paper, question, timeline } = fx;

  // ── ① 没设顾问 ──
  await seed("none", { reviews: [...twice, "pass"] });
  await review("none");
  await settle("none");
  assert.deepEqual(turnsOf("none").map((turn) => turn.who), ["reviewer", "executor", "reviewer", "executor", "reviewer"], "没设顾问：熔断轮照旧直接修");
  const breakerRepair = turnsOf("none", "executor")[1]!.prompt;
  assert.ok(breakerRepair.includes("已熔断") && breakerRepair.includes("二选一"), "交接里还是原来那段熔断指令");
  assert.ok(!breakerRepair.includes("顾问"), "一个字都没多");
  const noneRun = (await db.select().from(freeReviewRuns).where(eq(freeReviewRuns.taskId, "none")))[0]!;
  assert.ok(breakerRepair.includes(await freeRepairPrompt("none", { ...noneRun, currentRound: 2 })), "交接正文逐字节就是修复交接那一份");
  assert.equal((await advices("none")).length, 0);
  assert.deepEqual((await fx.state("none")).advices, []);

  await fx.useAdvisor(true);

  // ── ② 首次熔断问一次 → 拒绝后继续修 → 再熔断找用户 ──
  let blockedOnce: Array<string | null> = [];
  await seed("loop", {
    reviews: [...twice, { findings: ["成品里又混进了别的任务的文件"], recurs: { "1": "1.2.1" } }, "pass"],
    advisor: async (turn) => {
      for (const file of ["requirements.md", "rounds.md", "changes.md"]) {
        assert.ok(turn.prompt.includes(`/advice/`) && turn.prompt.includes(file), `材料里有 ${file}`);
      }
      const dir = /- (\S+)\/requirements\.md/.exec(turn.prompt)![1]!;
      assert.ok(existsSync(join(dir, "rounds.md")), "顾问在看的时候材料还在");
      assert.equal((await turn.call("/ask", { question: "问一句" })).status, 409, "顾问那一轮不提问");
      const bad = await turn.call("/free-workflow/advice/submit", paper({ sites: [] }));
      assert.equal(bad.status, 400);
      assert.match(bad.body.error, /sites 必填/, "少了同类位置当场退回");
      const good = await turn.call("/free-workflow/advice/submit", paper());
      assert.equal(good.status, 200, JSON.stringify(good.body));
    },
    executor: async (turn, nth) => {
      if (nth !== 2) return;
      blockedOnce = [await completionAdviceBlock("loop"), await completionAdviceBlock("loop")];
      const adviceId = turn.prompt.match(/adviceId="([^"]+)"/)![1]!;
      assert.match((await turn.call("/free-workflow/advice/respond", { stance: "adopt", summary: "照做。" })).body.error, /adviceId 必填/);
      const vague = await turn.call("/free-workflow/advice/respond", { adviceId, stance: "reject", summary: "我不同意" });
      assert.match(vague.body.error, /reason/, "拒绝要有依据");
      const said = await turn.call("/free-workflow/advice/respond", {
        adviceId, stance: "reject", summary: "另一处走的是另一条路，不会混。", reason: "详情那一处读的是另一份清单", plan: "只改列表那一处",
      });
      assert.equal(said.status, 200, JSON.stringify(said.body));
      assert.equal((await turn.call("/free-workflow/advice/respond", { adviceId, stance: "adopt", summary: "改主意了" })).status, 409, "只表一次态");
    },
  });
  await review("loop");
  await settle("loop");
  assert.deepEqual(turnsOf("loop").map((turn) => turn.who), ["reviewer", "executor", "reviewer", "advisor", "executor", "reviewer"],
    "第一次熔断先问顾问再修；拒绝之后照常修完、照常复审；第二次熔断不再问，停住");
  const repair = turnsOf("loop", "executor")[1]!.prompt;
  assert.ok(repair.includes("没修全") && repair.includes("详情那一处") && repair.includes("respond_advice"), "修复交接带着结论、同类位置和怎么表态");
  assert.ok(repair.includes("已熔断"), "原来那段熔断指令还在");
  assert.match(blockedOnce[0] ?? "", /respond_advice/, "没表态就确认完成，提醒一次");
  assert.equal(blockedOnce[1], null, "第二次放行");
  const [asked, back] = await advices("loop");
  assert.equal((await advices("loop")).length, 2);
  assert.equal(asked!.trigger, "breaker"); assert.equal(asked!.decidedBy, "advisor"); assert.equal(asked!.stance, "reject");
  assert.equal(back!.trigger, "recurred"); assert.equal(back!.status, "awaiting_user"); assert.equal(back!.previousId, asked!.id);
  assert.ok(!existsSync(join(fx.root, "runs", "loop", "advice", asked!.id)), "顾问的材料用完就删");
  const waiting = await fx.task("loop");
  assert.equal(waiting.question, adviceQuestionText(back!.question!));
  assert.ok(waiting.question!.includes("成品里又混进了别的任务的文件") && waiting.question!.includes("方向没错") && waiting.question!.includes("拒绝"),
    `题里带着这次的结果、顾问的建议和执行者的表态：${waiting.question}`);
  assert.deepEqual(checkAdviceQuestion(back!.question!), [], "系统自己出的题也过得了那道格式闸");
  assert.equal(waiting.status, "done", "停下来等用户，不改任务状态");
  let view = (await fx.state("loop")).advices;
  assert.deepEqual([view[0]!.aftermath?.recurred, view[0]!.aftermath?.conclusion], [true, "verify_failed"], "下一轮审查又报了它：查得到");

  const chosen = await fx.post(`/tasks/loop/free-workflow/advice/${back!.id}/choose`, { choice: 1, note: "别再认是谁写的了" });
  assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
  await settle("loop");
  const decidedTurn = turnsOf("loop", "executor")[2]!.prompt;
  assert.ok(decidedTurn.includes(adviceChoiceText(back!.question!.choices[0]!)) && decidedTurn.includes("别再认是谁写的了"), "执行者收到用户选的那一项和补的话");
  assert.ok(decidedTurn.includes("用户选了") && decidedTurn.includes("建议怎么做"), "连同顾问说过的来龙去脉");
  view = (await fx.state("loop")).advices;
  assert.deepEqual([view[1]!.status, view[1]!.decidedBy, view[1]!.chosen], ["decided", "user", 1]);
  assert.equal(turnsOf("loop", "reviewer").length, 4, "复审预约还在：执行者改完接着审");
  assert.equal(turnsOf("loop", "advisor").length, 1, "从头到尾同一条谱系只问了一次");
  assert.equal((await fx.post(`/tasks/loop/free-workflow/advice/${back!.id}/choose`, { choice: 1 })).status, 409, "选过了就不再收");

  // ── ③ 五种结论的去向（没修全见 ②） ──
  await seed("approach", { reviews: [...twice, "pass"], advisor: async (turn) => {
    assert.equal((await turn.call("/free-workflow/advice/submit", paper({ conclusion: "wrong_approach", sites: [], alternative: "交付时让执行者点名" }))).status, 200);
  } });
  await review("approach"); await settle("approach");
  assert.deepEqual(turnsOf("approach").map((turn) => turn.who), ["reviewer", "executor", "reviewer", "advisor", "executor", "reviewer"]);
  assert.ok(turnsOf("approach", "executor")[1]!.prompt.includes("替代做法：交付时让执行者点名"), "做法不对：替代做法交给执行者");
  assert.equal((await fx.state("approach")).advices[0]!.aftermath?.recurred, false, "下一轮没再报：顾问说对了");

  for (const conclusion of ["requirement", "out_of_scope"] as const) {
    const id = `ask-${conclusion}`;
    await seed(id, { reviews: [...twice, "pass"], advisor: async (turn) => {
      const missing = await turn.call("/free-workflow/advice/submit", paper({ conclusion, sites: [] }));
      assert.match(missing.body.error, /question 必填/, "这两种一律由用户定，没有选择题不收");
      const hollow = question();
      hollow.choices[1]!.sees = "不再被审查挑出漏洞";
      const refused = await turn.call("/free-workflow/advice/submit", paper({ conclusion, sites: [], question: hollow }));
      assert.equal(refused.status, 400);
      assert.match(refused.body.error, /感觉不到/, "拿审查当好处的选项退回");
      assert.equal((await turn.call("/free-workflow/advice/submit", paper({ conclusion, sites: [], question: question() }))).status, 200);
    } });
    await review(id); await settle(id);
    assert.deepEqual(turnsOf(id).map((turn) => turn.who), ["reviewer", "executor", "reviewer", "advisor"], `${conclusion}：停下来等用户，不发修复`);
    assert.equal((await fx.task(id)).question, adviceQuestionText(question()));
    assert.equal((await advices(id))[0]!.status, "awaiting_user");
  }
  // 选「先这样」：到此为止，自动复审一并作罢，也不叫醒执行者；决定在记录里看得到。
  const stopAnswer = await fx.post("/tasks/ask-requirement/free-workflow/advice/" + (await advices("ask-requirement"))[0]!.id + "/choose", { choice: 3 });
  assert.equal(stopAnswer.status, 200);
  await settle("ask-requirement");
  assert.deepEqual(turnsOf("ask-requirement").map((turn) => turn.who), ["reviewer", "executor", "reviewer", "advisor"], "选了到此为止：执行者不响应，也不再审");
  const halted = await fx.task("ask-requirement");
  assert.deepEqual([halted.question, halted.status], [null, "done"]);
  const [haltView] = (await fx.state("ask-requirement")).advices;
  assert.deepEqual([haltView!.status, haltView!.decidedBy, haltView!.chosen, haltView!.quiet], ["decided", "user", 3, true]);
  // 不点选项、直接打一句：照他的话走，同时把选项给执行者，没答到就重新问。
  const typed = await fx.post("/tasks/ask-out_of_scope/answer", { answer: "那就别管草稿了" });
  assert.equal(typed.status, 200);
  await settle("ask-out_of_scope");
  assert.match(turnsOf("ask-out_of_scope", "executor")[1]!.prompt, /用户没有从选项里选，写的是：那就别管草稿了/);
  assert.equal((await advices("ask-out_of_scope"))[0]!.chosen, null);

  await seed("unsure", { reviews: [...twice, "pass"], advisor: async (turn) => {
    await turn.call("/free-workflow/advice/submit", paper({ conclusion: "undecided", sites: [], summary: "材料里看不出用户更在意哪个。" }));
  } });
  await review("unsure"); await settle("unsure");
  assert.deepEqual(turnsOf("unsure").map((turn) => turn.who), ["reviewer", "executor", "reviewer", "advisor", "executor", "reviewer"], "判断不了：照原流程修");
  assert.match(turnsOf("unsure", "executor")[1]!.prompt, /只供参考，照报告修/);
  assert.equal((await advices("unsure"))[0]!.decidedBy, null);
  // 有区别的「没修全」也归用户。
  await seed("impact", { reviews: [...twice], advisor: async (turn) => {
    await turn.call("/free-workflow/advice/submit", paper({ userImpact: ["effect"], question: question() }));
  } });
  await review("impact"); await settle("impact");
  assert.equal(turnsOf("impact", "executor").length, 1, "选哪个用起来不一样：由用户定");
  assert.ok((await fx.task("impact")).question);

  // ── ④ 顾问坏了 / 被停 ──
  const { viewOf } = await import("../src/im/attention.js");
  const who = (id: string) => turnsOf(id).map((turn) => turn.who);
  const upToAdvisor = ["reviewer", "executor", "reviewer", "advisor"];
  const waitsForUser = async (id: string) => {
    const view = await viewOf(id);
    const turn = view?.turn;
    assert.deepEqual([view?.review.pending, turn?.kind === "accept" && turn.reviewFailed && !turn.reviewStale], [false, true], `${id}：停下来等用户，不当成还在走`);
  };
  await seed("silent", { reviews: [...twice, "pass"], advisor: async (turn, nth) => {
    if (nth === 3) assert.equal((await turn.call("/free-workflow/advice/submit", paper())).status, 200);
  } });
  await review("silent"); await settle("silent");
  assert.deepEqual(who("silent"), upToAdvisor, "没交卷：不自动开修");
  assert.equal((await advices("silent"))[0]!.status, "failed");
  assert.match(timeline("silent"), /顾问这次没有给出判断：说完了却没有交卷。修复没有自动开始/, "为什么没问成写在会话里");
  await waitsForUser("silent");
  assert.equal((await fx.post("/tasks/silent/free-workflow/advice", { note: "看看是不是想多了" })).status, 202);
  await settle("silent");
  assert.deepEqual((await fx.state("silent")).advices!.map((item) => item.retryable), [false, true], "接着问的是最近没问成的那一次");
  assert.equal((await fx.post("/tasks/silent/free-workflow/advice", {})).status, 202);
  await settle("silent");
  assert.deepEqual(who("silent"), [...upToAdvisor, "advisor", "advisor", "executor", "reviewer"], "再请一次、问出来了：照样接着修、接着审");
  const [first, , second] = await advices("silent");
  assert.equal(second!.userNote, "看看是不是想多了", "没另写就接着用上次的话");
  assert.deepEqual([second!.trigger, second!.round, second!.lineages, second!.status], ["breaker", first!.round, first!.lineages, "decided"], "问的还是原来那件事");
  assert.ok(turnsOf("silent", "advisor")[1]!.prompt.includes("已经不收敛了"));
  const resumed = turnsOf("silent", "executor")[1]!.prompt;
  assert.ok(resumed.includes("respond_advice") && resumed.includes("已熔断") && resumed.includes("看看是不是想多了"), "交接带着结论和用户写的话");

  await seed("crash", { reviews: [...twice, { findings: ["成品里又混进了别的任务的文件"], recurs: { "1": "1.2.1" } }], advisor: async () => { throw new Error("authentication required"); } });
  await review("crash"); await settle("crash");
  assert.deepEqual(who("crash"), upToAdvisor, "崩了：不自动开修");
  assert.equal((await advices("crash"))[0]!.endedNote, "authentication required", "写的是执行器报的真实原因");
  await waitsForUser("crash");
  assert.equal((await fx.post("/tasks/crash/free-workflow/advice", { note: "只看乱码" })).status, 202);
  await settle("crash");
  assert.equal((await fx.post("/tasks/crash/free-workflow/advice", { note: null })).status, 202);
  await settle("crash");
  assert.deepEqual((await advices("crash")).map((row) => row.userNote), [null, "只看乱码", null], "明着清空的不再带上");
  assert.equal((await fx.post("/tasks/crash/free-workflow/review/repair", {})).status, 200, "不等顾问也能自己让它修");
  await settle("crash");
  assert.deepEqual(who("crash"), [...upToAdvisor, "advisor", "advisor", "executor", "reviewer", "advisor"], "修完照样自动复审；又熔断还会再问");
  assert.ok(!turnsOf("crash", "executor")[1]!.prompt.includes("顾问"), "没问出判断，交接里不提它");

  let hang = () => {};
  const waitFor = async (id: string) => {
    for (let i = 0; i < 200 && !turnsOf(id, "advisor").length; i++) await new Promise((resolve) => setTimeout(resolve, 25));
    await new Promise((resolve) => setTimeout(resolve, 100));
    return (await advices(id))[0]!;
  };
  await seed("slow", { reviews: [...twice, "pass"], advisor: () => new Promise<void>((resolve) => { hang = resolve; }) });
  await review("slow");
  await expireAdvice((await waitFor("slow")).id);
  await settle("slow"); hang();
  assert.deepEqual(who("slow"), upToAdvisor, "超时：停掉它，不自动开修");
  assert.match(timeline("slow"), /超过 30 分钟没有交卷/);

  await seed("halted", { reviews: [...twice, "pass"], advisor: (_turn, nth) => nth > 1 ? Promise.resolve() : new Promise<void>((resolve) => { hang = resolve; }) });
  await review("halted");
  await waitFor("halted");
  // 顾问看着的时候用户说的话排着，不插进来。
  assert.equal(stopTask("halted"), true);
  await settle("halted"); hang();
  assert.equal(turnsOf("halted", "executor").length, 1, "被人按停：不自动开修");
  assert.deepEqual([(await advices("halted"))[0]!.status, (await fx.task("halted")).status], ["stopped", "done"], "任务状态原样");
  assert.match(timeline("halted"), /修复没有自动开始/);
  // 停下以后自己另约的审查是另一条链：照旧算审查还没完。
  await waitsForUser("halted");
  const reserved = await fx.app.request("/tasks/halted/free-workflow/review-reservation", {
    method: "PUT", body: JSON.stringify({ reviewerId: "reviewer", checkMode: "logic", retryLimit: 1 }), headers: { "content-type": "application/json" },
  });
  assert.equal(reserved.status, 200, await reserved.text());
  assert.equal((await viewOf("halted"))?.review.pending, true);
  // 之后任务跑过别的回合：再请就是另一次，不接着旧的那一次往下修。
  await db.update(tasks).set({ directionEpoch: (await fx.task("halted")).directionEpoch + 1 }).where(eq(tasks.id, "halted"));
  assert.equal((await fx.post("/tasks/halted/free-workflow/advice", {})).status, 202);
  assert.deepEqual([(await advices("halted"))[1]!.trigger, (await advices("halted"))[1]!.repairAfter], ["manual", false]);
  await settle("halted");

  // 被停、作废的没问出判断，同一个问题又熔断照样先问，不直接开修。
  await seed("again", { reviews: [...twice, { findings: ["成品里又混进了别的任务的文件"], recurs: { "1": "1.2.1" } }], advisor: (_turn, nth) => nth > 1 ? Promise.resolve() : new Promise<void>((resolve) => { hang = resolve; }) });
  await review("again");
  await waitFor("again");
  assert.equal(stopTask("again"), true);
  await settle("again"); hang();
  assert.equal((await fx.post("/tasks/again/free-workflow/review/repair", {})).status, 200);
  await settle("again");
  assert.deepEqual(who("again"), [...upToAdvisor, "executor", "reviewer", "advisor"]);
  const { planBreaker } = await import("../src/advice/breaker.js");
  const [stoppedOnce] = await advices("again");
  const planned = (patch: Partial<typeof stoppedOnce>) => planBreaker([{ root: stoppedOnce!.lineages[0]!, finding: 1, length: 2 } as never], [{ ...stoppedOnce!, ...patch }], true)?.kind;
  const said = { conclusion: "incomplete" };
  assert.deepEqual([planned({}), planned({ status: "superseded" }), planned({ ...said, status: "superseded" }), planned({ ...said, status: "stopped" }), planned({ ...said, status: "decided" })],
    ["ask", "ask", "ask", "ask", "recurred"], "只有问出判断、作了数的才算问过");

  // ── ⑤ 次数用完 ──
  await seed("spent", { reviews: [...twice], advisor: async (turn) => { await turn.call("/free-workflow/advice/submit", paper()); } });
  await review("spent", 1); await settle("spent");
  assert.deepEqual(turnsOf("spent").map((turn) => turn.who), ["reviewer", "executor", "reviewer", "advisor"], "先问好，等用户决定");
  const clicked = await fx.post("/tasks/spent/free-workflow/review/repair", {});
  assert.equal(clicked.status, 200, JSON.stringify(clicked.body));
  await settle("spent");
  assert.ok(turnsOf("spent", "executor")[1]!.prompt.includes("顾问先看过这个问题的方向"), "点「按意见修复」时带上顾问的判断");

  // 跨任务查：看它准不准。
  const all = await (await fx.app.request("/review-advices?limit=500")).json() as { advices: Array<{ taskId: string; taskTitle: string }> };
  assert.equal(all.advices.length, (await db.select().from(reviewAdvices)).length);
  assert.ok(all.advices.every((item) => item.taskTitle === item.taskId));
  assert.equal((await db.select().from(tasks).where(eq(tasks.status, "failed"))).length, 0, "没有一条任务因为顾问被记成失败");
} catch (error) {
  failure = error;
}
await fx.finish(failure, "review advice ok");
