// 等验收的任务和目标分支冲突：后台算、只做标记，用户点「解决」才叫醒（src/merge-conflict-watch.ts、merge-conflict-handoff.ts）。
//
//  W1 目标分支动过、合不进去了：标上哪条分支、哪些文件；仓库的引用、索引、工作区一个字没动；**从不自动叫醒**；
//  W2 两边的提交都没动就不再算；命令行里解掉、提交之后标记自己消失；
//  W3 没算出来不当冲突（仓库自配的合并驱动、git 出错），原来的标记也不留着误报；
//  W4 点「解决」（两个页面一起点）：只叫醒一次，页面先说已交给它、再说正在解决，重新读库还在；那一轮结束没解掉就能再点，
//     解掉标记消失；
//  W5 没送到（分组暂停着）：说清没送到，可以再点；
//  W6 不该管的不标、不接：在项目目录里干活的、已验收的、还在跑的、只打标签的（标上之后才改成这样的也一样）；
//  W7 点了还没轮到它、目标分支已经改得合得来了：作废，不白叫一轮；
//  W8 审查、讨论、顾问还没说完（顾问看完、接下来那一笔还没办也算）：不标、点了不接；说完标记自己回来，页面收得到；
//     已经交给它的照旧显示；
//  W9 「解决」和用户起旁路两头互斥：登记到一半插进来的请顾问当场被拒、不留一条失败的记录；登记了还没起跑时派审、
//     重跑、讨论、辩论、请顾问都被拒；按预约开的审查抢在前头，交接记成没送到、不插进审查中间。
// 跑：npm -w server run test:merge-conflict
import {
  acceptTask, commit, db, git, groups, hold, inputsOf, project, release, request, row, runs, setup, sleep, started, tasks, teardown, until,
} from "./prerequisite-fixture.js";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { makeStep } from "@navi/shared/workflow";

const { conflictHandoffs, freeReviewDebates, freeReviewRuns, reviewAdvices, reviewAdvisors, taskMergeChecks } = await import("../src/db/schema.js");
const { enrichTasks } = await import("../src/task-store.js");
const { scanMergeConflicts } = await import("../src/merge-conflict-watch.js");
const { mergeOutcome } = await import("../src/merge-conflict-check.js");
const { sweepConflictHandoffs } = await import("../src/conflict-recovery.js");
const { bus } = await import("../src/bus.js");
const { adviceById, adviceValues, moveAdvice, patchAdvice, takeOwed } = await import("../src/advice/store.js");
const { deliverOwed } = await import("../src/advice/decide.js");
const { requestAdvice } = await import("../src/advice/run.js");
const { startDiscussion } = await import("../src/discussion.js");
const { startFreeReview } = await import("../src/free-workflow.js");
const { startFreeReviewDebate } = await import("../src/free-review-debate.js");
const { reopenFailedFreeReview } = await import("../src/free-review-round.js");
const { openConflictHandoff } = await import("../src/conflict-ledger.js");
const { flushConflictHandoff } = await import("../src/accept-conflict.js");
const { disputeOpenSettled } = await import("../src/dispute-open-sync.js");

const snapshot = async (id: string) => (await enrichTasks([await row(id)]))[0]!;
const mark = async (id: string) => (await snapshot(id)).mergeConflict ?? null;
const check = async (id: string) => (await db.select().from(taskMergeChecks).where(eq(taskMergeChecks.taskId, id))).at(0) ?? null;
const click = (id: string) => request("POST", `/tasks/${id}/merge-conflict/handoff`);
const errorOf = async (response: Response) => ((await response.json()) as { error?: string }).error ?? "";
const repoState = (repo: string) => [git(repo, "for-each-ref"), git(repo, "status", "--porcelain"), readFileSync(join(repo, ".git", "index")).toString("base64")].join("\n");
const quiet = (id: string) => until(`${id} 退干净`, async () => !runs.turnIdentity(id) && (await row(id)).status === "done");
const resolve = (path: string) => {
  try { git(path, "merge", "--no-edit", "main"); } catch { /* 冲突就是要它冲突 */ }
  writeFileSync(join(path, "same.txt"), "两边都要\n");
  git(path, "add", "-A");
  git(path, "commit", "-m", "resolve");
};

try {
  await setup();
  const p = await project();
  const a = await p.task("a");
  const ws = await p.finish(a, "same.txt", "任务的写法\n");
  const calm = await p.task("calm");
  await p.finish(calm);
  started.push(a, calm);

  // ── W1 ──
  await scanMergeConflicts();
  assert.equal(await mark(a), null, "合得进去：什么都不显示");
  commit(p.repo, "same.txt", "main 的写法\n");
  const before = repoState(p.repo);
  const taskState = git(ws.path, "status", "--porcelain");
  const pushed: string[] = [];
  const off = bus.subscribe((event) => { if (event.type === "task.updated") pushed.push(event.task.id); });
  const revision = (await snapshot(a)).backgroundRevision ?? 0;
  await scanMergeConflicts();
  assert.deepEqual(await mark(a), { targetBranch: "main", conflictFiles: ["same.txt"], handoff: null });
  assert.equal(await mark(calm), null, "没冲突的那条不标");
  assert.deepEqual(pushed, [a], "看得见的变了才推快照");
  assert.ok(((await snapshot(a)).backgroundRevision ?? 0) > revision, "水位往前走，页面才认得出是新的");
  assert.equal(repoState(p.repo), before, "分支、索引、工作区都没动");
  assert.equal(git(ws.path, "status", "--porcelain"), taskState);
  console.log("✓ W1 目标分支动过之后标出冲突，仓库没动");

  // ── W2 ──
  const first = await check(a);
  await sleep(20);
  await scanMergeConflicts();
  await scanMergeConflicts();
  assert.deepEqual(await check(a), first, "两边的提交都没动：不再算");
  assert.deepEqual(pushed, [a], "也不重推");
  assert.equal(inputsOf(a).length, 0, "从不自动叫醒");
  assert.equal((await db.select().from(conflictHandoffs)).length, 0);
  resolve(ws.path);
  await scanMergeConflicts();
  assert.equal(await mark(a), null, "命令行里解掉：标记自己消失");
  console.log("✓ W2 提交没动不重算；冲突没了标记消失");

  // ── W3 ──
  {
    const bad = await mergeOutcome(p.repo, "1".repeat(40), ws.head);
    assert.equal(bad.state, "unknown", "git 出错不是冲突");
    commit(p.repo, "same.txt", "main 又改\n");
    await scanMergeConflicts();
    assert.ok(await mark(a));
    git(p.repo, "config", "merge.mine.driver", "true");
    commit(p.repo, ".gitattributes", "same.txt merge=mine\n");
    await scanMergeConflicts();
    assert.equal((await check(a))?.state, "unknown");
    assert.equal(await mark(a), null, "没算出来：不报冲突");
    assert.match(await errorOf(await click(a)), /没能算出/);
    git(p.repo, "config", "--unset", "merge.mine.driver");
    commit(p.repo, ".gitattributes", "\n");
    await scanMergeConflicts();
    assert.ok(await mark(a), "能算了：照实标");
    console.log("✓ W3 没算出来的不误报");
  }

  // ── W4 ──
  {
    const main = git(p.repo, "rev-parse", "main");
    const clicks = await Promise.all([click(a), click(a), click(a)]);
    assert.deepEqual(clicks.map((response) => response.status), [200, 200, 200]);
    assert.ok(["queued", "working"].includes((await mark(a))?.handoff?.state ?? ""), "按下去马上看得见");
    await until("送到", () => inputsOf(a).length === 1);
    await until("正在解决", async () => (await mark(a))?.handoff?.state === "working");
    assert.equal((await click(a)).status, 200, "已经在解：再点还是那一次");
    await sleep(300);
    assert.equal(inputsOf(a).length, 1, "连点只叫醒一次");
    assert.match(inputsOf(a)[0]!.input, /用户让你来解/);
    release(a);
    await quiet(a);
    await until("没解掉：说清，能再点", async () => (await mark(a))?.handoff?.state === "ended");
    await sweepConflictHandoffs();
    await scanMergeConflicts();
    assert.equal(inputsOf(a).length, 1, "没解掉也不自动再叫");
    pushed.length = 0;
    commit(ws.path, "more.txt", "命令行里又提交了一份\n");
    await scanMergeConflicts();
    assert.deepEqual((await mark(a))?.handoff, null, "提交变了：上一轮没解掉那句不作数了");
    assert.deepEqual(pushed, [a], "冲突文件一样也要推，开着的页面才不留着那句旧话");
    hold(a);
    assert.equal((await click(a)).status, 200);
    await until("再叫一次", () => inputsOf(a).length === 2);
    resolve(ws.path);
    release(a);
    await quiet(a);
    await until("解掉：标记消失", async () => (await mark(a)) === null);
    assert.equal(git(p.repo, "rev-parse", "main"), main, "目标分支没动");
    assert.match(await errorOf(await click(a)), /已经没有冲突了/);
    console.log("✓ W4 点了才叫醒、连点一次、状态落库、没解掉能再点、解掉消失");
  }

  // ── W5 ──
  {
    commit(p.repo, "same.txt", "main 第三次改\n");
    await scanMergeConflicts();
    await db.update(groups).set({ paused: true }).where(eq(groups.id, p.group));
    const count = inputsOf(a).length;
    assert.equal((await click(a)).status, 200);
    await until("没送到", async () => (await mark(a))?.handoff?.state === "failed");
    assert.match((await mark(a))?.handoff?.note ?? "", /分组已暂停/);
    assert.equal(inputsOf(a).length, count);
    await db.update(groups).set({ paused: false }).where(eq(groups.id, p.group));
    assert.equal((await click(a)).status, 200, "可以再点");
    await until("这回送到了", () => inputsOf(a).length === count + 1);
    await quiet(a);
    console.log("✓ W5 没送到说清、能再点");
  }

  // ── W7 ──
  {
    const waiting = await p.task("waiting");
    const own = await p.finish(waiting, "wait.txt", "任务的写法\n");
    started.push(waiting);
    commit(p.repo, "wait.txt", "main 的写法\n");
    await scanMergeConflicts();
    const turn = runs.claimOwnTurn(waiting)!;
    assert.equal((await click(waiting)).status, 200);
    assert.equal((await mark(waiting))?.handoff?.state, "queued");
    commit(p.repo, "wait.txt", "任务的写法\n"); // 任务这边没动，是目标分支改得合得来了
    runs.releaseTurn(waiting, turn);
    await until("冲突没了：作废，标记消失", async () => (await mark(waiting)) === null);
    await quiet(waiting);
    assert.equal(inputsOf(waiting).length, 0, "不白叫一轮");
    assert.equal(git(own.path, "rev-parse", "HEAD"), own.head);
    console.log("✓ W7 排着的时候目标分支改得合得来了：不叫");
  }

  // ── W6 ──
  {
    const shared = await p.task("shared", { useWorktree: false });
    await db.update(tasks).set({ status: "done" }).where(eq(tasks.id, shared));
    const busy = await p.task("busy");
    await p.finish(busy, "busy.txt", "任务\n");
    const tagged = await p.task("tagged");
    await p.finish(tagged, "busy.txt", "另一条\n");
    const accept = makeStep("accept", "accept");
    if (accept.kind === "accept") accept.p = { strategy: "tag", clean: "none" };
    await db.update(tasks).set({ workflow: JSON.stringify({ workspace: "isolated", steps: [makeStep("run", "run"), makeStep("human", "human"), accept] }),
      workflowMode: "preset", workflowAt: "human" }).where(eq(tasks.id, tagged));
    const merged = await p.task("merged");
    await p.finish(merged, "merged.txt");
    assert.equal((await acceptTask(merged)).accepted, true);
    commit(p.repo, "busy.txt", "main\n");
    await scanMergeConflicts();
    assert.ok(await mark(busy));
    await db.update(tasks).set({ status: "running" }).where(eq(tasks.id, busy));
    assert.equal(await mark(busy), null, "在跑的不标");
    assert.equal((await click(busy)).status, 409);
    await db.update(tasks).set({ status: "done" }).where(eq(tasks.id, busy));
    // 标上之后流程改成只打标签：不再等合并，标记跟着消失。
    await db.update(tasks).set({ workflow: (await row(tagged)).workflow, workflowMode: "preset", workflowAt: "human" }).where(eq(tasks.id, busy));
    assert.equal((await check(busy))?.state, "conflict", "上次算的还在库里");
    for (const id of [shared, tagged, merged, busy]) {
      assert.equal(await mark(id), null, id);
      assert.equal((await click(id)).status, 409, id);
    }
    assert.match(await errorOf(await click(merged)), /已经验收过了/);
    console.log("✓ W6 不该管的不标、不接");
  }

  // ── W8 ──
  {
    const seen = await p.task("seen");
    await p.finish(seen, "seen.txt", "任务的写法\n");
    started.push(seen);
    commit(p.repo, "seen.txt", "main 的写法\n");
    await scanMergeConflicts();
    assert.ok(await mark(seen));
    const revisionOf = async () => (await snapshot(seen)).backgroundRevision ?? 0;
    let turns = 0;
    const hidden = async (why: RegExp, aside: string) => {
      assert.equal(await mark(seen), null, `不标（${why.source}）`);
      assert.equal((await snapshot(seen)).aside, aside, "快照上写着此刻归谁，门禁那一路照它收起");
      const refused = await click(seen);
      assert.equal(refused.status, 409);
      assert.match(await errorOf(refused), why);
      assert.equal(inputsOf(seen).length, turns);
    };
    const epoch = (await row(seen)).directionEpoch;
    const base = await revisionOf();
    await db.insert(reviewAdvices).values(adviceValues({ id: "advice", taskId: seen, trigger: "breaker", status: "running", epoch }));
    await hidden(/顾问正在看/, "advice");
    assert.ok(await revisionOf() > base, "水位往前走：迟到的旧快照盖不回来");
    // 看完了、接下来那一笔还没办：任务看着是空的，仍然归它。
    await moveAdvice("advice", "running", { status: "decided", resumeEpoch: epoch });
    await hidden(/顾问正在看/, "advice");
    await disputeOpenSettled(seen);
    pushed.length = 0;
    const owed = await revisionOf();
    assert.equal(await takeOwed((await adviceById("advice"))!), true);
    await until("那一笔办完：推一份新快照", async () => pushed.includes(seen));
    assert.ok(await mark(seen), "还冲突着：标记自己回来");
    assert.ok(await revisionOf() > owed);
    // 任务换了方向，欠着的那一笔不作数了：不再占着。
    await patchAdvice({ id: "advice", taskId: seen }, { resumeEpoch: epoch + 1 });
    assert.ok(await mark(seen));
    await patchAdvice({ id: "advice", taskId: seen }, { resumeEpoch: null });
    // 真的把活交给执行者、它做完了：占着的那一段是方向往前走才结束的，顾问那一行一个字没动，版本照样得往前走。
    await patchAdvice({ id: "advice", taskId: seen }, { trigger: "manual", conclusion: "incomplete", decidedBy: "advisor", resumeEpoch: epoch });
    const held = await snapshot(seen);
    assert.equal(held.aside, "advice");
    await deliverOwed((await adviceById("advice"))!);
    await until("执行者收到", () => inputsOf(seen).length === 1);
    release(seen);
    await quiet(seen);
    const after = await snapshot(seen);
    assert.equal(after.aside, undefined);
    assert.ok(after.mergeConflict, "没解掉：标记回来");
    assert.ok(after.backgroundRevision! > held.backgroundRevision!, "之前那份旧快照迟到了也盖不掉它");
    hold(seen);
    turns = 1;

    const at = new Date().toISOString();
    await db.insert(freeReviewRuns).values({ id: "review", taskId: seen, reviewerName: "审查者", agentType: "claude", checkMode: "logic",
      status: "reviewing", currentRound: 1, retryLimit: 0, createdAt: at, updatedAt: at } as typeof freeReviewRuns.$inferInsert);
    await hidden(/审查正在进行/, "review");
    await db.update(freeReviewRuns).set({ status: "passed" }).where(eq(freeReviewRuns.id, "review"));
    assert.ok(await mark(seen), "审完回来");
    await db.insert(freeReviewDebates).values({ id: "talk", kind: "discussion", roundId: "", runId: "", round: 0, taskId: seen, status: "running", startedAt: at, updatedAt: at });
    await hidden(/正在讨论/, "talk");
    await db.update(freeReviewDebates).set({ status: "synthesizing" }).where(eq(freeReviewDebates.id, "talk"));
    await hidden(/正在讨论/, "talk");
    await db.update(freeReviewDebates).set({ status: "finished" }).where(eq(freeReviewDebates.id, "talk"));
    assert.ok(await mark(seen), "说完回来");

    const turn = runs.claimOwnTurn(seen)!;
    assert.equal((await click(seen)).status, 200);
    await patchAdvice({ id: "advice", taskId: seen }, { status: "running" });
    assert.equal((await mark(seen))?.handoff?.state, "queued", "已经交给它的照旧显示");
    await patchAdvice({ id: "advice", taskId: seen }, { status: "decided" });
    release(seen);
    runs.releaseTurn(seen, turn);
    await until("送到", () => inputsOf(seen).length === 2);
    await quiet(seen);
    console.log("✓ W8 审查、讨论、顾问还没说完时不标不接，说完自己回来");
  }

  // ── W9 ──
  {
    const both = await p.task("both");
    await p.finish(both, "both.txt", "任务的写法\n");
    started.push(both);
    commit(p.repo, "both.txt", "main 的写法\n");
    await scanMergeConflicts();
    await db.insert(reviewAdvisors).values({ owner: "", agentType: "claude", updatedAt: new Date().toISOString() });
    // 「解决」查完旁路、正在写重算结果的那一刻，另一个窗口点了「请顾问」。
    await db.delete(taskMergeChecks).where(eq(taskMergeChecks.taskId, both));
    const insert = db.insert.bind(db);
    let asked: Promise<unknown> | null = null;
    db.insert = ((table: Parameters<typeof insert>[0]) => {
      if (table === taskMergeChecks && !asked) asked = requestAdvice(both, null).then(() => "接了", (error: Error) => error.message);
      return insert(table);
    }) as typeof db.insert;
    const solved = await click(both);
    db.insert = insert;
    assert.ok(asked, "确实插在了登记之前");
    assert.equal(solved.status, 200);
    assert.match(String(await asked), /正有别的操作/);
    assert.equal((await db.select().from(reviewAdvices).where(eq(reviewAdvices.taskId, both))).length, 0, "不留一条失败的顾问记录");
    await until("只有解冲突那一轮", () => inputsOf(both).length === 1);
    release(both);
    await quiet(both);
    await until("结算完", async () => (await mark(both))?.handoff?.state === "ended");

    const queue = async () => {
      const { sourceCommit, targetCommit } = (await check(both))!;
      return (await openConflictHandoff({ taskId: both, kind: "target", sourceCommit, files: ["both.txt"], prompt: "解冲突",
        others: [{ kind: "target", id: "branch:main", name: "main", branch: "main", commit: targetCommit }] }))!;
    };
    const queued = await queue();
    for (const [what, start] of [
      ["派审", () => startFreeReview(both, { reviewerId: "nobody", checkMode: "logic", retryLimit: 0 }, { holdTurn: true })],
      ["重跑审查", () => reopenFailedFreeReview(both, { holdTurn: true })],
      ["讨论", () => startDiscussion(both, { topic: "怎么解", rounds: 1, guests: [{ agentType: "codex" }] }, { holdTurn: true })],
      ["请顾问", () => requestAdvice(both, null)],
      ["辩论", () => startFreeReviewDebate(both, {}, { holdTurn: true })],
    ] as const) await assert.rejects(async () => { await start(); }, /已经交给它解冲突了/, what);

    // 预约开的审查不走那道拦：交接起跑前自己认出来，不插进去。
    const at = new Date().toISOString();
    await db.insert(freeReviewRuns).values({ id: "reserved", taskId: both, reviewerName: "审查者", agentType: "claude", checkMode: "logic",
      status: "reviewing", currentRound: 1, retryLimit: 0, createdAt: at, updatedAt: at } as typeof freeReviewRuns.$inferInsert);
    flushConflictHandoff(both);
    const handoff = async () => (await db.select().from(conflictHandoffs).where(eq(conflictHandoffs.id, queued.id))).at(0)!;
    await until("记成没送到", async () => (await handoff()).phase === "failed");
    assert.match((await handoff()).note ?? "", /审查正在进行/);
    await quiet(both);
    assert.equal(inputsOf(both).length, 1, "审查中间不多叫一轮");
    await db.update(freeReviewRuns).set({ status: "passed" }).where(eq(freeReviewRuns.id, "reserved"));
    assert.equal((await mark(both))?.handoff?.state, "failed", "审完标记回来，能再点");
    console.log("✓ W9 「解决」和起旁路两头互斥");
  }
  off();
  console.log("merge conflict watch: ok");
} finally {
  await teardown();
}
