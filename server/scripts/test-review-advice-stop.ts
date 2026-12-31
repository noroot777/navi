// 顾问的回合被用户按停之后，交没交过卷都不自动往下走（走真的派发链，advice-fixture.ts）。
//
//   ① 正在跑的被停：老版本起跑、记录上没有会话的那一次也一样；没被停的老记录照卷子办；
//   ② 重启对账：库里说得清是自己跑完的照卷子办，被停的、说不清的（没有关联、会话找不到、没有收尾也没有退出码）不办；
//   ③ 到点时回合已经没了：同一套判法，不因为交过卷就照办；
//   ④ 按停之后正在收尾时到点：还算用户按停的；
//   ⑤ 停没停在收尾时一次定死：定下来之后按的停止答「停不住」并留痕、不留标记给下一轮，定下来之前接下的一定算数；
//     结论落库、没问成要接着修、到点停下这几条路都一样；
//   ⑥ 答复「停下了」之前已经写进记录：这中间服务断了，重启也认得；起跑前被撤回的也不往下走；
//   ⑦ 起跑途中按的停：先认下再写状态。认下了就真停，封了口就说停不住；写 canceled 等着的时候回合换了、收完了都不写。
//     停止入口、撤回开工请求、撤回队列推进、停用账号是同一个裁决（stop-request.ts）。
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import * as fx from "./advice-fixture.js";

let failure: unknown = null;
try {
  const { expireAdvice, reconcileAdvices, settleAdviceTurn } = await import("../src/advice/run.js");
  const { adviceValues } = await import("../src/advice/store.js");
  const { submittedAdviceOf } = await import("../src/advice/input.js");
  const { claimOwnTurn, closeStop, freezeStartingTurn, isCanceling, markStopped, releaseTurn, stopClosed, stopTask, trackRun, untrackRun } = await import("../src/runs.js");
  const { mountTaskRunRoutes } = await import("../src/task-run-routes.js");
  const { recentRejectionNotices } = await import("../src/user-action-rejection.js");
  const { groups } = await import("../src/db/schema.js");
  const routes = new Hono();
  mountTaskRunRoutes(routes);
  const stop = async (id: string) => {
    const response = await routes.request(`/tasks/${id}/stop`, { method: "POST" });
    return { status: response.status, body: await response.json() as any };
  };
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

  // ── ⑤ ──
  // 收尾已经定了「没停」、要把结局写进库的那一刻，停止才到。
  const realUpdate = db.update.bind(db);
  const atOutcome = (id: string, act: () => Promise<void>): (() => void) => {
    let done = false;
    (db as any).update = (table: unknown) => {
      const builder = realUpdate(table as typeof reviewAdvices) as any;
      if (table !== reviewAdvices) return builder;
      const set = builder.set.bind(builder);
      builder.set = (patch: Record<string, unknown>) => {
        const query = set(patch);
        if (done || !patch.finishedAt) return query;
        done = true;
        const where = query.where.bind(query);
        query.where = (...condition: unknown[]) => {
          const ready = where(...condition);
          const returning = ready.returning.bind(ready);
          ready.returning = (...fields: unknown[]) => act().then(() => returning(...fields));
          return ready;
        };
        return query;
      };
      return builder;
    };
    return () => { (db as any).update = realUpdate; assert.ok(done, `${id}：没等到写结局那一刻`); };
  };
  await fx.useAdvisor(true);
  for (const [id, body, status, executors] of [
    ["c-technical", technical, "decided", 2], ["c-asks", requirement, "awaiting_user", 1], ["c-silent", null, "failed", 1], ["c-overdue", technical, "decided", 2],
  ] as const) {
    const { release } = await lingering(id, body, false);
    let answer: Awaited<ReturnType<typeof stop>> | null = null;
    const restore = atOutcome(id, async () => { answer = await stop(id); });
    if (id === "c-overdue") {
      await expireAdvice((await only(id)).id);
      assert.equal(stopTask(id), false, "到点已经停了它，再按的停止不混成一个");
    }
    release();
    await settle(id); restore();
    assert.equal(answer!.status, 409, `${id}：停不住就说停不住`);
    assert.match(answer!.body.error, /没有停住什么/);
    assert.ok((await recentRejectionNotices(id)).some((notice) => notice.action === "停止" && /没有停住什么/.test(notice.reason)), `${id}：刷新后还看得到`);
    assert.deepEqual([(await only(id)).status, turnsOf(id, "executor").length, isCanceling(id), stopClosed(id)], [status, executors, false, false], id);
    assert.notEqual((await fx.task(id)).status, "canceled", `${id}：下一轮不受影响`);
  }

  // 走停止入口、定下来之前接下的：答复的时候已经写在记录里。
  const accepted = await lingering("c-accepted", technical, false);
  const answer = await stop("c-accepted");
  assert.deepEqual([answer.status, answer.body.stopped, (await only("c-accepted")).endedNote], [200, true, "被停下了"]);
  const again = atOutcome("c-accepted", async () => { assert.deepEqual(await stop("c-accepted"), { status: 200, body: { stopped: true } }, "连着按两下，第二下也是停下了"); });
  await settle("c-accepted"); accepted.release(); again();
  assert.deepEqual([(await only("c-accepted")).status, turnsOf("c-accepted", "executor").length], ["stopped", 1]);

  // 定论本身：只定一次、换一条路再问还是它，封上之后哪种停止都接不下，放锁就清。
  const turn = claimOwnTurn("t-late", "side")!;
  const handle = { kill() {} };
  trackRun("t-late", handle);
  assert.equal(stopTask("t-late", "paused"), true);
  assert.deepEqual([closeStop("t-late"), closeStop("t-late"), stopTask("t-late"), freezeStartingTurn("t-late"), isCanceling("t-late")], ["paused", "paused", false, false, false]);
  untrackRun("t-late", handle); releaseTurn("t-late", turn);
  assert.equal(stopClosed("t-late"), false);
  const starting = claimOwnTurn("t-late", "side")!;
  freezeStartingTurn("t-late", "canceled");
  assert.equal(closeStop("t-late"), "canceled", "起跑那一刻按的停，没赶上起跑前那道闸也算");
  releaseTurn("t-late", starting);

  // ── ⑥ ──
  await fx.useAdvisor(false);
  await put("d-noted", { endedAt: at }, { endedNote: "被停下了" });
  await put("d-noted-exit0", { agentRcPath: rc("0") }, { endedNote: "被停下了" });
  await put("d-noted-silent", { endedAt: at }, { endedNote: "被停下了", conclusion: null, submission: null });
  await reconcileAdvices();
  for (const id of ["d-noted", "d-noted-exit0", "d-noted-silent"]) { await settle(id); assert.deepEqual([(await only(id)).status, turnsOf(id).length], ["stopped", 0], id); }

  await fx.useAdvisor(true);
  await seed("d-paused", { reviews: [] });
  await db.insert(groups).values({ id: "g", projectId: "p", name: "g", mode: "parallel", paused: true, createdAt: at } as typeof groups.$inferInsert);
  await db.update(fx.tasks).set({ groupId: "g" }).where(eq(fx.tasks.id, "d-paused"));
  assert.equal((await fx.post("/tasks/d-paused/free-workflow/advice", {})).status, 202);
  await settle("d-paused");
  assert.deepEqual([(await only("d-paused")).status, turnsOf("d-paused").length], ["stopped", 0], "起跑前被撤回：算被停下的");

  // ── ⑦ ──
  await fx.useAdvisor(false);
  const { requestStop, landStoppedStart } = await import("../src/stop-request.js");
  const { cancelQueueAdvance } = await import("../src/queue-advance-retry.js");
  const { stopWorkOfSuspended } = await import("../src/auth/suspend-work.js");
  const { reclaimTurn } = await import("../src/runs.js");
  const asks = submittedAdviceOf(requirement, { dispute: false, canDefer: false });
  const statusOf = async (id: string) => (await fx.task(id)).status;
  const set = (id: string, patch: Partial<typeof fx.tasks.$inferInsert>) => db.update(fx.tasks).set(patch).where(eq(fx.tasks.id, id));
  /** 写状态的那笔事务开始之前插进一段（只插一次）。 */
  const realTransaction = db.transaction.bind(db);
  const beforeWrite = (act: () => Promise<void>) => {
    let done = false;
    (db as any).transaction = async (...args: unknown[]) => {
      if (!done) { done = true; await act(); }
      return (realTransaction as any)(...args);
    };
    return () => { (db as any).transaction = realTransaction; assert.ok(done, "没等到写状态那一刻"); };
  };
  const live = () => { let kills = 0; return { kill() { kills++; }, kills: () => kills }; };

  // 审查复现的顺序：起跑途中按停，写 canceled 等着的时候它起来了、也收完了。
  await put("s-window", { endedAt: at }, asks);
  await set("s-window", { status: "queued" });
  const windowTurn = claimOwnTurn("s-window", "advisor")!;
  const windowHandle = live();
  let restore = beforeWrite(async () => {
    trackRun("s-window", windowHandle);
    await set("s-window", { status: "running" });
    await settleAdviceTurn("s-window", "advisor", { sessionId: "s-window-advisor", stopped: null });
  });
  const windowStop = await stop("s-window"); restore();
  untrackRun("s-window", windowHandle); releaseTurn("s-window", windowTurn);
  assert.deepEqual([windowStop.status, windowStop.body.stopped, (await only("s-window")).status, (await fx.task("s-window")).question], [200, true, "stopped", null], "答应停下就真停下：不摆题");

  // 读状态的那一会儿里它起来、封口、落好了状态：没停住就说没停住，落好的状态不动。
  await put("s-closed", { endedAt: at }, asks);
  await set("s-closed", { status: "queued" });
  const closedTurn = claimOwnTurn("s-closed", "advisor")!;
  const closedHandle = live();
  trackRun("s-closed", closedHandle);
  closeStop("s-closed");
  const closedStop = await stop("s-closed");
  assert.deepEqual([closedStop.status, await statusOf("s-closed"), closedHandle.kills()], [409, "queued", 0]);
  assert.match(closedStop.body.error, /没有停住什么/);
  // 队列推进那条请求撤回也一样：占着的那一轮在收尾，不写 canceled。
  await set("s-closed", { status: "paused", queueAdvanceRequest: { id: "r", queueId: "q", resumePromptGeneration: (await fx.task("s-closed")).resumePromptGeneration, prevStatus: "paused" } });
  assert.deepEqual([await cancelQueueAdvance("s-closed"), await statusOf("s-closed")], [false, "paused"]);
  assert.deepEqual([(await stop("s-closed")).status, await statusOf("s-closed")], [409, "paused"]);
  untrackRun("s-closed", closedHandle); releaseTurn("s-closed", closedTurn);
  await set("s-closed", { queueAdvanceRequest: null });

  // 冻住的那一次退出了、别的回合占上了：canceled 不写到后来那一轮头上，也不冻它。
  await seed("s-next", { reviews: [] });
  await set("s-next", { status: "queued" });
  const first = claimOwnTurn("s-next")!;
  let next: ReturnType<typeof claimOwnTurn> = null;
  restore = beforeWrite(async () => { releaseTurn("s-next", first); next = claimOwnTurn("s-next"); await set("s-next", { status: "running" }); });
  const moved = await stop("s-next"); restore();
  assert.deepEqual([moved.status, moved.body.strandedTurn, await statusOf("s-next"), closeStop("s-next")], [200, false, "running", null]);
  assert.match(moved.body.note, /另一轮接手/);
  assert.equal(await landStoppedStart("s-next", first.seq, ["running"]), false);
  releaseTurn("s-next", next!);

  // 什么都没占着、写库时才有回合起来（或者占位转正成了真回合）：重新裁决，停的是真在跑的那一个。
  for (const id of ["s-rises", "s-promoted"]) {
    await seed(id, { reviews: [] });
    await set(id, { status: "running" });
    const hold = id === "s-promoted" ? claimOwnTurn(id, "lead-wake") : null;
    const handle = live();
    let turn = hold;
    restore = beforeWrite(async () => { turn = hold ? reclaimTurn(id, hold, "single") : claimOwnTurn(id); trackRun(id, handle); });
    const outcome = await requestStop(id); restore();
    assert.deepEqual([outcome.kind, handle.kills(), await statusOf(id)], ["killed", 1, "running"], id);
    untrackRun(id, handle); closeStop(id); releaseTurn(id, turn!);
  }
  // 真没有回合、状态停在半路：照旧落 canceled；刚好收完的不改。
  await seed("s-lost", { reviews: [] });
  await set("s-lost", { status: "running" });
  assert.deepEqual([(await requestStop("s-lost")).kind, await statusOf("s-lost")], ["idle", "canceled"]);
  await set("s-lost", { status: "running" });
  restore = beforeWrite(async () => { await set("s-lost", { status: "done" }); });
  const lost = await requestStop("s-lost"); restore();
  assert.deepEqual([lost, await statusOf("s-lost")], [{ kind: "nothing", status: "done" }, "done"]);

  // 停用账号：在收尾的停不住，等它收完、停它接着起的那一轮；真停住的才报进名单。
  for (const id of ["u-closing", "u-lost"]) { await seed(id, { reviews: [] }); await set(id, { status: "running", ownerUserId: "u" }); }
  const closing = claimOwnTurn("u-closing", "side")!;
  const closingHandle = live(); const repairHandle = live();
  trackRun("u-closing", closingHandle); closeStop("u-closing");
  let repair: ReturnType<typeof claimOwnTurn> = null;
  setTimeout(() => { untrackRun("u-closing", closingHandle); releaseTurn("u-closing", closing); repair = claimOwnTurn("u-closing"); trackRun("u-closing", repairHandle); }, 120);
  const suspended = await stopWorkOfSuspended("u");
  assert.deepEqual([suspended.stoppedTasks.sort(), closingHandle.kills(), repairHandle.kills(), await statusOf("u-closing"), await statusOf("u-lost")],
    [["u-closing", "u-lost"], 0, 1, "running", "canceled"]);
  untrackRun("u-closing", repairHandle); closeStop("u-closing"); releaseTurn("u-closing", repair!);
} catch (error) {
  failure = error;
}
await fx.finish(failure, "review advice stop ok");
