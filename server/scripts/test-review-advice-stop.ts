// 顾问的回合被用户按停之后，交没交过卷都不自动往下走（走真的派发链，advice-fixture.ts）。
//
//   ① 正在跑的被停：老版本起跑、记录上没有会话的那一次也一样；没被停的老记录照卷子办；
//   ② 重启对账：库里说得清是自己跑完的照卷子办，被停的、说不清的（没有关联、会话找不到、没有收尾也没有退出码）不办；
//   ③ 到点时回合已经没了：同一套判法，不因为交过卷就照办；
//   ④ 按停之后正在收尾时到点：还算用户按停的；收尾收到一半才按的停也算，标记不漏给下一轮。
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import * as fx from "./advice-fixture.js";

let failure: unknown = null;
try {
  const { expireAdvice, reconcileAdvices, settleAdviceTurn } = await import("../src/advice/run.js");
  const { adviceValues } = await import("../src/advice/store.js");
  const { submittedAdviceOf } = await import("../src/advice/input.js");
  const { isCanceling, markStopped, stopTask } = await import("../src/runs.js");
  const { db, reviewAdvices, sessions, settle, seed, review, turnsOf, advices, paper, question, timeline } = fx;

  const twice = [{ findings: ["成品里混进了别的任务的文件"] }, { findings: ["成品里还是混进了别的任务的文件"], recurs: { "1": "1.1.1" } }];
  const technical = paper({ conclusion: "wrong_approach", sites: [], alternative: "先登记再写文件" });
  const requirement = paper({ conclusion: "requirement", sites: [], question: question() });
  const only = async (id: string) => (await advices(id))[0]!;
  const until = async (what: string, ready: () => Promise<boolean>) => {
    for (let i = 0; i < 400; i++) { if (await ready()) return; await new Promise((resolve) => setTimeout(resolve, 25)); }
    throw new Error(`等不到：${what}`);
  };

  // ── ①④ ──
  await fx.useAdvisor(true);
  /** 熔断后请了顾问，它交完 `body`（null = 没交）还没退出；`legacy` 把记录改成老版本的样子。 */
  const lingering = async (id: string, body: Record<string, unknown> | null, legacy: boolean) => {
    let release = () => {};
    let ready = false;
    await seed(id, { reviews: [...twice, "pass"], advisor: async (turn) => {
      if (body) assert.equal((await turn.call("/free-workflow/advice/submit", body)).status, 200);
      ready = true;
      await new Promise<void>((resolve) => { release = resolve; });
    } });
    await review(id);
    await until(`${id} 的顾问交完卷`, async () => ready && !!(await only(id)).launchedAt);
    const sessionId = (await only(id)).sessionId;
    if (legacy) await db.update(reviewAdvices).set({ sessionId: null }).where(eq(reviewAdvices.taskId, id));
    return { sessionId, release: () => release() };
  };
  for (const [id, body, legacy] of [
    ["old-technical", technical, true], ["old-asks", requirement, true], ["old-silent", null, true], ["new-technical", technical, false],
  ] as const) {
    const { sessionId, release } = await lingering(id, body, legacy);
    assert.equal(stopTask(id), true);
    if (id === "new-technical") await expireAdvice((await only(id)).id);
    await settle(id); release();
    const row = await only(id);
    assert.deepEqual([row.status, row.endedNote, row.sessionId, !!row.submission], ["stopped", "被停下了", sessionId, !!body], id);
    assert.equal(turnsOf(id, "executor").length, 1, `${id}：不自动开修`);
    assert.deepEqual([(await fx.task(id)).question, (await fx.task(id)).status], [null, "done"], `${id}：不摆题，任务状态原样`);
    assert.match(timeline(id), /修复没有自动开始/);
  }
  const finished = await lingering("old-finished", technical, true);
  finished.release();
  await settle("old-finished");
  assert.deepEqual([(await only("old-finished")).status, (await only("old-finished")).sessionId], ["decided", finished.sessionId], "没被停的老记录照卷子办");
  assert.equal(turnsOf("old-finished", "executor").length, 2);

  // ── ② ──
  await fx.useAdvisor(false);
  const at = new Date().toISOString();
  const said = submittedAdviceOf(technical, { dispute: false, canDefer: false });
  const put = async (id: string, session: Partial<typeof sessions.$inferInsert> | "missing" | null, patch: Partial<typeof reviewAdvices.$inferInsert> = {}) => {
    await seed(id, { reviews: [] });
    if (session && session !== "missing") await db.insert(sessions).values({ id: `${id}-advisor`, taskId: id, role: "advisor", agentType: "opencode", executor: "opencode", startedAt: at, turnStartedAt: at, ...session });
    await db.insert(reviewAdvices).values(adviceValues({ taskId: id, trigger: "manual", status: "running", epoch: (await fx.task(id)).directionEpoch,
      agentType: "opencode", launchedAt: at, sessionId: session ? `${id}-advisor` : null, ...said, ...patch }));
  };
  const rc = (code: string) => { const path = join(fx.root, `${code}.agent-rc`); writeFileSync(path, code); return path; };
  const expected: Array<[string, Parameters<typeof put>[1], "decided" | "stopped", Parameters<typeof put>[2]?]> = [
    ["b-stopped", { endedAt: at, stoppedAs: "canceled" }, "stopped"],
    ["b-ended", { endedAt: at }, "decided"],
    ["b-exit0", { agentRcPath: rc("0") }, "decided"],
    ["b-exit143", { agentRcPath: rc("143") }, "stopped"],
    ["b-no-exit", { agentRcPath: join(fx.root, "没写出来.agent-rc") }, "stopped"],
    ["b-unlinked", null, "stopped"],
    ["b-missing", "missing", "stopped"],
    ["b-deadline", {}, "decided", { endedNote: "交卷之后迟迟没有结束，回合由 Navi 停下" }],
  ];
  for (const [id, session, , patch] of expected) await put(id, session, patch);
  await reconcileAdvices();
  for (const [id, , status] of expected) {
    await settle(id);
    assert.deepEqual([(await only(id)).status, turnsOf(id).length], [status, status === "decided" ? 1 : 0], id);
    assert.ok((await only(id)).submission, `${id}：卷子留在记录里`);
  }
  assert.equal((await only("b-stopped")).endedNote, "被停下了");
  for (const id of ["b-no-exit", "b-unlinked", "b-missing"]) assert.match((await only(id)).endedNote!, /确认不了是不是被停下的/, id);

  // 收尾的不是它那条会话、收尾的那一方没说停没停：都不照办。
  await put("t-other", {}); await put("t-silent", {});
  await settleAdviceTurn("t-other", "advisor", { sessionId: "别的会话", stopped: null });
  assert.equal((await only("t-other")).status, "running");
  await settleAdviceTurn("t-silent", "advisor");
  assert.equal((await only("t-silent")).status, "stopped");

  await put("t-late", {});
  markStopped("t-late", "canceled");
  await settleAdviceTurn("t-late", "advisor", { sessionId: "t-late-advisor", stopped: null });
  assert.deepEqual([(await only("t-late")).status, isCanceling("t-late")], ["stopped", false]);

  // ── ③ ──
  await put("e-stopped", { endedAt: at, stoppedAs: "canceled" }); await put("e-unlinked", null); await put("e-ended", { endedAt: at });
  for (const id of ["e-stopped", "e-unlinked", "e-ended"]) { await expireAdvice((await only(id)).id); await settle(id); }
  assert.deepEqual(await Promise.all(["e-stopped", "e-unlinked", "e-ended"].map(async (id) => [(await only(id)).status, turnsOf(id).length])),
    [["stopped", 0], ["stopped", 0], ["decided", 1]]);
} catch (error) {
  failure = error;
}
await fx.finish(failure, "review advice stop ok");
