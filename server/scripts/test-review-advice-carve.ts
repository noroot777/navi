// 顾问的选项说了「另开任务」：那条任务随卷子写好，用户选下就挂到回复框顶上，按「派出去」直接开工（src/advice/carve.ts）。
//
//   ① 选了到此为止那一项：不叫醒执行者也照样挂上，交给「派出去」那条路真的建得出任务；选别的项不挂；
//   ② 要接着改的那一项：挂上的同时告诉执行者别再做、别再挂；还没送出去就撤回的，挂着的跟着拿掉，重新选
//      只有一件、是另一件（id 不沿用：页面按 id 记着叉掉了、改过什么）；已经派出去了的，撤回重选不再挂；
//   ③ 自己写一句的不替他挂，任务的说明交给执行者；已经有同名的挂着就不挂第二件；
//   ④ 看驳回的：点的是哪一项就按哪一项挂，几项同一档裁定也不认错；没从顾问的选项里点的不挂，也不记成选了那一项；
//   ⑤ 卷子校验：说了另开却没写任务的退回；写了一半的说缺什么；转独立任务那一档不收。
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { parseDispatchSuggestions } from "@navi/shared/dispatch-suggestion";
import * as fx from "./advice-fixture.js";

let failure: unknown = null;
try {
  const { submittedAdviceOf, AdviceRejection } = await import("../src/advice/input.js");
  const { adviceValues } = await import("../src/advice/store.js");
  const { deliverOwed } = await import("../src/advice/decide.js");
  const { decideAdviceBy, reopenAdviceDecision } = await import("../src/advice/asked.js");
  const { mountDispatchSuggestionRoutes } = await import("../src/dispatch-suggestion-routes.js");
  const { advices, db, paper, post, review, reviewAdvices, seed, settle, task, tasks, turnsOf } = fx;
  const routes = new Hono();
  mountDispatchSuggestionRoutes(routes);

  const dispatch = { title: "修好接力移回原机", body: "移回原机时写不进只读文件。做完：来回接力两趟都不报错。" };
  const carving = (over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
    summary: "你要的已经能用了，剩下的是接力时才会遇到的问题。",
    choices: [
      { label: "先交付，接力问题另开任务", sees: "马上能用", loses: "移回原机暂时会报错", stop: true, dispatch, ...over },
      { label: "在这里一起修完", sees: "移回原机也不报错", loses: "要再等一两天" },
      { label: "先交付，接力先不管", sees: "马上能用，不再有后续", loses: "移回原机会一直报错", stop: true },
    ],
    recommended: 1, recommendReason: "要的已经做完了", ...extra,
  });
  const asked = (question: unknown = carving()) => submittedAdviceOf(paper({ conclusion: "out_of_scope", sites: [], question }), { dispute: false, canDefer: false });
  const put = async (id: string, question?: unknown) => {
    await seed(id, { reviews: [] });
    await db.insert(reviewAdvices).values(adviceValues({
      id: `${id}-a`, taskId: id, trigger: "manual", status: "awaiting_user", epoch: (await task(id)).directionEpoch, resumeEpoch: (await task(id)).directionEpoch,
      agentType: "opencode", ...asked(question),
    }));
    await deliverOwed((await advices(id))[0]!);
    assert.ok((await task(id)).question, `${id}：题摆出来了`);
  };
  const choose = (id: string, choice: number | null, note?: string) => post(`/tasks/${id}/free-workflow/advice/${id}-a/choose`, { choice, note });
  const hanging = async (id: string) => parseDispatchSuggestions((await task(id)).dispatchSuggestions);
  const launch = async (id: string, item: { id: string; title: string; body: string }) => routes.request(`/tasks/${id}/dispatch-suggestions/launch`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ order: "parallel", items: [{ id: item.id, title: item.title, body: item.body, target: { agentType: "gemini", executorId: null, model: null, reasoningEffort: null }, review: "none", worktreeBase: null }] }),
  });

  // ── ① ──
  await put("stop");
  assert.deepEqual(await hanging("stop"), [], "没选之前不挂");
  const before = (await task("stop")).updatedAt;
  assert.equal((await choose("stop", 1)).status, 200);
  await settle("stop");
  const [hung] = await hanging("stop");
  assert.deepEqual([hung!.title, hung!.wait, hung!.base, turnsOf("stop").length, (await task("stop")).question], [dispatch.title, "none", "here", 0, null]);
  assert.ok(hung!.body.startsWith(dispatch.body) && hung!.body.includes("（stop）"), hung!.body);
  assert.ok((await task("stop")).updatedAt > before, "页面按更新时刻合并，挂上那一下要看得见");
  // 建出来的那条当场开工，没有给它写剧本：台子会打一句「剧本出错」，跟这里要看的无关。
  const launched = await launch("stop", hung!);
  const built = await launched.json() as any;
  assert.equal(launched.status, 200, JSON.stringify(built));
  const child = await task(built.tasks[0].id);
  assert.deepEqual([child.title, child.dispatchedBy, await hanging("stop")], [dispatch.title, "stop", []]);

  await put("other");
  assert.equal((await choose("other", 3)).status, 200);
  assert.deepEqual(await hanging("other"), [], "选的那一项没有要另开的，不挂");

  // ── ② ──
  await put("goes", carving({ stop: false, dispatch: { ...dispatch, base: "trunk" } }));
  assert.equal((await choose("goes", 1)).status, 200);
  await settle("goes");
  assert.deepEqual((await hanging("goes")).map((item) => [item.title, item.base]), [[dispatch.title, "trunk"]]);
  assert.match(turnsOf("goes", "executor")[0]!.prompt, /「修好接力移回原机」已经挂在用户的回复框顶上/);

  await put("back", carving({ stop: false }));
  const pick = (messageId: string) => db.transaction((transaction) => decideAdviceBy(transaction, "back", { adviceId: "back-a" }, { id: messageId, text: "选这个", chosen: 1 }));
  assert.equal(await pick("m1"), true);
  const [firstHung] = await hanging("back");
  assert.ok(firstHung);
  assert.equal(await db.transaction((transaction) => reopenAdviceDecision(transaction, "m1")), true);
  assert.deepEqual(await hanging("back"), [], "撤回了，挂着的跟着拿掉");
  assert.equal(await pick("m2"), true);
  const again = await hanging("back");
  assert.equal(again.length, 1);
  assert.notEqual(again[0]!.id, firstHung.id, "重新挂上的是另一件，页面上记着的「叉掉了」「改过」不会落到它头上");
  // 派出去了才撤回：那条已经在做，重选同一项不再挂一遍。
  const relaunched = await launch("back", again[0]!);
  assert.equal(relaunched.status, 200, JSON.stringify(await relaunched.clone().json()));
  assert.equal(await db.transaction((transaction) => reopenAdviceDecision(transaction, "m2")), true);
  assert.equal(await pick("m3"), true);
  assert.deepEqual(await hanging("back"), [], "已经派出去的不再挂第二件");

  // ── ③ ──
  await put("own");
  assert.equal((await choose("own", null, "按第一个来吧")).status, 200);
  await settle("own");
  assert.deepEqual(await hanging("own"), []);
  const told = turnsOf("own", "executor")[0]!.prompt;
  assert.ok(told.includes("suggest_dispatch") && told.includes(dispatch.body), told);

  await put("twice");
  const mine = { ...hung!, id: "mine", batch: "mine" };
  await db.update(tasks).set({ dispatchSuggestions: JSON.stringify([mine]) }).where(eq(tasks.id, "twice"));
  assert.equal((await choose("twice", 1)).status, 200);
  assert.deepEqual((await hanging("twice")).map((item) => item.id), ["mine"]);

  // ── ④ ──
  await fx.useAdvisor(true);
  const ruling = carving({ resolution: "withdrawn", stop: undefined });
  const same = { ...ruling, choices: [{ ...ruling.choices[2]!, resolution: "withdrawn" }, { ...ruling.choices[1]!, resolution: "upheld" }, ruling.choices[0]!] };
  const disputed = async (id: string, question: unknown = same) => {
    await seed(id, {
      reviews: [{ findings: ["移回原机报错"] }],
      executor: async (turn, nth) => { if (nth === 1) await turn.call("/free-workflow/review/dispute", { reason: "不是这条任务的事", summary: "这一条不该在这里改。" }); },
      advisor: async (turn) => { const said = await turn.call("/free-workflow/advice/submit", paper({ conclusion: "out_of_scope", sites: [], question })); assert.equal(said.status, 200, JSON.stringify(said.body)); },
    });
    await review(id); await settle(id);
    return (await advices(id))[0]!;
  };
  const picked = await disputed("ruled");
  assert.equal((await post(`/tasks/ruled/free-workflow/advice/${picked.id}/choose`, { choice: 3 })).status, 200);
  assert.deepEqual([(await advices("ruled"))[0]!.chosen, (await hanging("ruled")).map((item) => item.title)], [3, [dispatch.title]], "两项同一档，挂的是他点的那一项");
  assert.match((await hanging("ruled"))[0]!.body, /相关的审查报告：.*report\.md/);
  const elsewhere = await disputed("elsewhere", { ...same, choices: same.choices.slice(1) });
  const { resolveFreeReviewDispute } = await import("../src/free-review-dispute.js");
  await resolveFreeReviewDispute("elsewhere", "withdrawn", null, { runId: elsewhere.runId!, round: elsewhere.round! });
  assert.deepEqual([await hanging("elsewhere"), (await advices("elsewhere"))[0]!.chosen], [[], null], "没点那一项：不挂，也不记成他选了它");

  // ── ⑤ ──
  const refused = (question: unknown, context = { dispute: false, canDefer: false }) => {
    try { submittedAdviceOf(paper({ conclusion: "out_of_scope", sites: [], question }), context); return ""; }
    catch (error) { assert.ok(error instanceof AdviceRejection); return error.message; }
  };
  for (const label of ["先交付，接力问题另开任务", "接力的问题转成独立任务", "先交付，剩下的派出去"]) {
    assert.match(refused(carving({ label, dispatch: undefined })), /第 1 个选项说了要另开任务，却没写 dispatch/, label);
  }
  for (const label of ["不另开任务，先这样", "新任务默认收起来", "先交付，子任务照旧显示"]) assert.equal(refused(carving({ label, dispatch: undefined })), "", label);
  assert.match(refused(carving({ dispatch: { title: "", body: "" } })), /缺 title[\s\S]*缺 body/);
  assert.match(refused(carving({ dispatch: { ...dispatch, title: "长".repeat(41) } })), /最多 40 字/);
  const deferring = { ...ruling, choices: ruling.choices.map((choice, index) => ({ ...choice, resolution: index ? "withdrawn" : "deferred" })) };
  const deferred = submittedAdviceOf(paper({ conclusion: "out_of_scope", sites: [], question: deferring }), { dispute: true, canDefer: true });
  assert.equal(deferred.question!.choices[0]!.dispatch, undefined, "那一档裁下去就建好了，不再挂一件");
} catch (error) { failure = error; }
await fx.finish(failure, "advice carve: ok");
