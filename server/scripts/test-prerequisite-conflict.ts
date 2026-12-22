// 前置都站稳了、代码却合不到一起：自动叫醒其中一条去解，解完重新审过，下游自己开工（src/prerequisite-conflict.ts）。
//
//  C1 两条都合适：叫排在后面的那条，只叫一次（两个下游都等它）；下游页面说「正在解和谁的冲突」而不是开不了工；
//     解完照它上次审查的配置重新审一轮，审过两个下游都自动开工，手里有两边的代码；
//  C2 叫醒了没解掉：停下来交给用户，再扫多少遍都不再叫；「再解一次」叫一次（连点两下也只有一次），解掉就开工；停着的时候不空转；
//  C3 解到一半被用户停下：记着是你停的，不再自动叫它；
//  C4 和目标分支冲突：叫那条前置把目标分支合进来；解完目标分支又动、又撞上：不循环，停下来；
//  C5 挑谁：后面那条不合适就叫前面那条；一条都不合适就停住说清为什么，合适了自己再来；
//  C6 解到一半提问：下游看得到它在等答复，不当成解完；
//  C7 两两合得来、合在一起才冲突的：叫最后那条，把前面几方按顺序合进来；只交了不相干的改动不算解掉；
//  C8 git 自己没算成：不当冲突、不叫醒谁；
//  C9 交接还排着没送出去、目标分支动了：冲突没了就作废，还在就照送、账上换成此刻那一版。
// 跑：npm -w server run test:merge-conflict
import {
  api, commit, db, freeReviewRuns, git, hasStarted, hold, holdForPrerequisites, inputsOf, notePrerequisiteProgress, project, release, request, review, row,
  runs, setup, sleep, started, step, sweepConflictHandoffs, sweepLaunchRequests, tasks, teardown, until, view,
} from "./prerequisite-fixture.js";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { desc, eq } from "drizzle-orm";
import { prerequisiteStepText } from "@navi/shared/prerequisites";

const { conflictHandoffs, sessions } = await import("../src/db/schema.js");
const { mountReviewerProfileRoutes } = await import("../src/reviewer-profiles.js");
const { reportFreeReviewConclusion } = await import("../src/free-workflow.js");
const { freeReviewReportPath } = await import("../src/free-review-files.js");
const { sessionTranscriptPath } = await import("../src/transcript.js");
const { prerequisiteStart } = await import("../src/prerequisite-start-point.js");
const { onTurnReleasedAlso } = await import("../src/turn-release.js");
const { mergeTogether } = await import("../src/merge-together.js");
const { openConflictHandoff } = await import("../src/conflict-ledger.js");
const { deliverConflictHandoff } = await import("../src/conflict-delivery.js");
mountReviewerProfileRoutes(api);

const run = async (id: string) => (await request("POST", `/tasks/${id}/run`)).json() as Promise<{ waiting?: boolean; blocked?: boolean; reason?: string }>;
const ledger = (taskId: string) => db.select().from(conflictHandoffs).where(eq(conflictHandoffs.taskId, taskId)).orderBy(conflictHandoffs.createdAt);
const phases = async (taskId: string) => (await ledger(taskId)).map((entry) => entry.phase);
const asked = (taskId: string) => inputsOf(taskId).filter((entry) => entry.input.includes("需要你解冲突"));
const quiet = async (id: string) => until(`${id} 退干净`, async () => !runs.turnIdentity(id) && (await row(id)).status !== "running");
/** 假装智能体干的活：把 `ref` 合进来、冲突的文件写成两边都要。 */
const resolve = (path: string, ref: string, file = "same.txt", value = "两边都要\n") => {
  try { git(path, "merge", "--no-edit", ref); } catch { /* 冲突就是要它冲突 */ }
  writeFileSync(join(path, file), value);
  git(path, "add", "-A");
  git(path, "commit", "-m", "resolve");
};
/** 两遍全扫：该叫的早叫了，不该叫的扫多少遍都不叫。 */
const sweepTwice = async (ids: string[]) => {
  for (let index = 0; index < 2; index++) {
    ids.forEach((id) => notePrerequisiteProgress(id));
    await sweepConflictHandoffs();
    await sweepLaunchRequests();
    await sleep(400);
  }
};
let releases = 0;
onTurnReleasedAlso(() => { releases += 1; });
/** 停住就真的停着：没有新动静时，不许为了再判一遍反复占锁、放锁（放锁又补扫，曾经 200ms 一轮停不下来）。 */
const idle = async (what: string) => {
  await sleep(800); // 前面动静引出来的那一扫先走完
  const before = releases;
  await sleep(1_500);
  assert.equal(releases - before, 0, `${what}：停住期间还在反复判定`);
};
/** 一对改了同一个文件的前置，加一个建在它们上面的下游。 */
async function pair(p: Awaited<ReturnType<typeof project>>, tag = "") {
  const a = await p.task(`a${tag}`);
  const b = await p.task(`b${tag}`);
  const d = await p.task(`d${tag}`, { prerequisites: [a, b] });
  const aWs = await p.finish(a, "same.txt", "一种写法\n");
  const bWs = await p.finish(b, "same.txt", "另一种写法\n");
  started.push(a, b, d);
  return { a, b, d, aWs, bWs };
}

try {
  await setup();

  // ── C1 ──
  {
    const p = await project();
    const { a, b, d, aWs, bWs } = await pair(p);
    const d2 = await p.task("d2", { prerequisites: [b, a] });
    started.push(d2);
    const reviewer = (await (await request("POST", "/reviewer-profiles", { name: "细审", agentType: "claude" })).json() as { id: string }).id;
    await review(a, "passed", "passed");
    const first = await review(b, "passed", "passed");
    await db.update(freeReviewRuns).set({ reviewerId: reviewer, checkMode: "syntax", retryLimit: 2, note: "看仔细点" }).where(eq(freeReviewRuns.id, first));

    const answer = await run(d);
    assert.equal(answer.waiting, true);
    assert.equal(answer.blocked, false, "有人去解：不是开不了工");
    await until("后面那条被叫醒", () => asked(b).length === 1);
    await run(d2);
    const waiting = await view(d);
    assert.equal(waiting.blocked, null);
    assert.equal(waiting.waiting, true);
    const link = waiting.prerequisites.find((entry) => entry.taskId === b)!;
    assert.equal(link.step, "resolving");
    assert.equal(link.resolving?.review, true, "它审过：解完还要审过");
    assert.equal(prerequisiteStepText(link), `正在解和「${a}」的冲突`);
    const input = asked(b)[0]!.input;
    assert.match(input, /下游等着开工/);
    assert.ok(input.includes(aWs.head) && input.includes("same.txt") && input.includes("ask_question") && input.includes("git merge --abort"));
    await until("说清为什么叫醒它", async () => (await db.select().from(sessions).where(eq(sessions.taskId, b)))
      .some((session) => readFileSync(sessionTranscriptPath(b, session.id), "utf8").includes("需要你解冲突")));

    resolve(bWs.path, aWs.head);
    release(b);
    const latest = async () => (await db.select().from(freeReviewRuns).where(eq(freeReviewRuns.taskId, b)).orderBy(desc(freeReviewRuns.createdAt)).limit(1)).at(0)!;
    await until("解完重新开了一轮审查", async () => (await latest()).id !== first);
    hold(b);
    const again = await latest();
    assert.deepEqual([again.reviewerId, again.checkMode, again.retryLimit, again.note], [reviewer, "syntax", 2, "看仔细点"], "照上次审查的配置");
    await sleep(500);
    assert.equal(hasStarted(d), false, "还没审过：下游不起");
    await until("审查者起跑", () => runs.turnIdentity(b) !== null && inputsOf(b).length >= 2);
    const report = freeReviewReportPath(b, again.id, 1);
    mkdirSync(dirname(report), { recursive: true });
    writeFileSync(report, "没有问题。\n");
    await reportFreeReviewConclusion(b, "verified");
    release(b);
    await until("审过：两个下游都自己开工", () => hasStarted(d) && hasStarted(d2));
    for (const id of [d, d2]) assert.equal(git(p.path(id), "show", "HEAD:same.txt"), "两边都要");
    assert.equal(asked(b).length, 1, "几个下游等它：只叫醒一次");
    assert.equal(asked(a).length, 0, "前面那条没被打扰");
    assert.equal(git(aWs.path, "rev-parse", "HEAD"), aWs.head, "另一条前置的分支没被动过");
    assert.deepEqual(await phases(b), ["resolved"]);
    console.log("✓ C1 叫后面那条、只叫一次、解完按原配置重审、审过两个下游自动开工");
  }

  // ── C2 ──
  {
    const p = await project();
    const { a, b, d, aWs, bWs } = await pair(p);
    release(b); // 什么都不干就结束
    await run(d);
    await until("那一轮结束：没解掉", async () => (await phases(b)).join() === "ended");
    await until("停下来交给用户", async () => !!(await view(d)).blocked);
    const blocked = await view(d);
    assert.match(blocked.blocked!, new RegExp(`「${a}」和「${b}」的改动合不到一起；让「${b}」解过一次，没解掉`));
    assert.deepEqual(blocked.conflict, { files: ["same.txt"], canRetry: true });
    await sweepTwice([a, b]);
    assert.equal(asked(b).length, 1, "同一对只自动叫一次");
    assert.equal(asked(a).length, 0, "也不换另一条去叫");
    await idle("没解掉、等用户点");

    hold(b);
    const path = `/tasks/${d}/prerequisites/resolve-conflict`;
    const clicks = await Promise.all([request("POST", path), request("POST", path)]);
    assert.deepEqual(clicks.map((response) => response.status), [200, 200]);
    await until("再叫一次", () => asked(b).length === 2);
    await sleep(300);
    assert.equal(asked(b).length, 2, "连点两下只叫一次");
    assert.equal((await view(d)).blocked, null);
    resolve(bWs.path, aWs.head);
    release(b);
    await until("没审过的：解完就开工", () => hasStarted(d));
    assert.deepEqual(await phases(b), ["ended", "resolved"]);
    console.log("✓ C2 没解掉就停、不再自动叫；再解一次只叫一次，解掉自动开工");
  }

  // ── C3 ──
  {
    const p = await project();
    const { a, b, d } = await pair(p);
    await run(d);
    await until("在解", async () => asked(b).length === 1 && (await phases(b)).join() === "delivered");
    assert.equal((await request("POST", `/tasks/${b}/stop`)).status, 200);
    await quiet(b);
    assert.equal((await row(b)).status, "done", "回到叫醒之前的完成态");
    await until("下游停下来说清", async () => /被你停下了/.test((await view(d)).blocked ?? ""));
    await sweepTwice([a, b]);
    assert.equal(asked(b).length, 1, "你停下的不再自动叫");
    assert.equal((await view(d)).conflict?.canRetry, true);
    assert.deepEqual(await phases(b), ["ended"]);
    console.log("✓ C3 用户停下之后不再自动叫醒");
  }

  // ── C4 ──
  {
    const p = await project();
    const a = await p.task("a");
    const aWs = await p.finish(a, "same.txt", "任务的写法\n");
    commit(p.repo, "same.txt", "main 的写法\n");
    const d = await p.task("d", { prerequisites: [a] });
    started.push(a, d);
    const mainHead = git(p.repo, "rev-parse", "main");
    await run(d);
    await until("叫醒那条前置", () => asked(a).length === 1);
    assert.match(asked(a)[0]!.input, /git merge main/);
    assert.equal(prerequisiteStepText((await view(d)).prerequisites[0]!), "正在解和 main 的冲突");
    resolve(aWs.path, "main");
    // 解的这会儿目标分支又动了、又跟它撞上。
    commit(p.repo, "same.txt", "main 又改了\n");
    release(a);
    await until("解掉的是当时那一份", async () => (await phases(a)).join() === "resolved");
    await until("又撞上：停下来", async () => /解过一次，之后又冲突了/.test((await view(d)).blocked ?? ""));
    await sweepTwice([a]);
    assert.equal(asked(a).length, 1, "不循环");
    assert.equal(git(p.repo, "rev-parse", "main~1"), mainHead, "目标分支只有测试自己的提交");
    console.log("✓ C4 和目标分支冲突叫前置来合；又撞上不循环");
  }

  // ── C5 ──
  {
    const p = await project();
    const { a, b, d } = await pair(p);
    await db.update(tasks).set({ question: "选哪个？" }).where(eq(tasks.id, b));
    await run(d);
    await until("后面那条在等答复：叫前面那条", () => asked(a).length === 1);
    assert.equal(asked(b).length, 0);
    assert.equal((await ledger(a))[0]!.others[0]!.after, true, "记着另一方排在它后面");

    const two = await pair(p, "x");
    await db.update(tasks).set({ question: "选哪个？" }).where(eq(tasks.id, two.a));
    await db.update(tasks).set({ resumePrompt: "接着" }).where(eq(tasks.id, two.b));
    const refused = await run(two.d);
    assert.equal(refused.blocked, true);
    assert.match(refused.reason ?? "", /合不到一起；没有能自动去解的（.*在等你答复.*）/);
    assert.deepEqual((await view(two.d)).conflict, { files: ["same.txt"], canRetry: false });
    await idle("几条下游一起停着");
    await db.update(tasks).set({ resumePrompt: null }).where(eq(tasks.id, two.b));
    notePrerequisiteProgress(two.b);
    await until("合适了：自己来", () => asked(two.b).length === 1);
    console.log("✓ C5 只叫合适的那条；都不合适说清为什么");
  }

  // ── C6 ──
  {
    const p = await project();
    const { b, d, aWs, bWs } = await pair(p);
    await run(d);
    await until("在解", async () => asked(b).length === 1 && (await phases(b)).join() === "delivered");
    await db.update(tasks).set({ question: "留哪一边？" }).where(eq(tasks.id, b));
    release(b);
    await quiet(b);
    await sleep(300);
    assert.deepEqual(await phases(b), ["delivered"], "停在提问上：不算结束");
    assert.equal(await step(b), "question");
    resolve(bWs.path, aWs.head);
    await db.update(tasks).set({ question: null }).where(eq(tasks.id, b));
    await sweepConflictHandoffs();
    await until("答完解掉：开工", () => hasStarted(d));
    console.log("✓ C6 提问时等答复");
  }

  // ── C7 ──
  {
    const p = await project();
    // a 把目录改了名，b、c 各在旧、新位置加一个同名文件：两两都合得来，三条放一起才冲突。
    git(p.repo, "config", "merge.directoryRenames", "true");
    mkdirSync(join(p.repo, "dir"));
    commit(p.repo, "dir/seed", "seed\n");
    const add = async (tag: string, change: (path: string) => void) => {
      const id = await p.task(tag);
      const { path } = await p.finish(id, `${tag}.txt`);
      change(path);
      git(path, "add", "-A");
      git(path, "commit", "-m", "改动");
      return { id, path, head: git(path, "rev-parse", "HEAD") };
    };
    const put = (path: string, dir: string, value: string) => { mkdirSync(join(path, dir), { recursive: true }); writeFileSync(join(path, dir, "new"), value); };
    const a = await add("a", (path) => { git(path, "mv", "dir", "moved"); });
    const b = await add("b", (path) => put(path, "dir", "b 的\n"));
    const c = await add("c", (path) => put(path, "moved", "c 的\n"));
    for (const [one, two] of [[a, b], [a, c], [b, c]] as const) {
      assert.equal((await mergeTogether(p.repo, [one.head, two.head])).kind, "clean", "两两都合得来");
    }
    const d = await p.task("d", { prerequisites: [a.id, b.id, c.id] });
    started.push(a.id, b.id, c.id, d);
    await run(d);
    await until("叫最后那条", () => asked(c.id).length === 1);
    const { input } = asked(c.id)[0]!;
    assert.ok(input.indexOf(a.head) > 0 && input.indexOf(a.head) < input.indexOf(b.head), "按顺序合前面几方");
    // 只交了一份不相干的改动就结束：跟每一方单独都合得来，合在一起还是冲突 —— 不算解掉。
    commit(c.path, "note.txt", "不相干\n");
    release(c.id);
    await until("没解掉", async () => (await phases(c.id)).join() === "ended");
    await until("停下来交给用户", async () => /解过一次，没解掉/.test((await view(d)).blocked ?? ""));
    hold(c.id);
    assert.equal((await request("POST", `/tasks/${d}/prerequisites/resolve-conflict`)).status, 200);
    await until("再叫一次", () => asked(c.id).length === 2);
    git(c.path, "merge", "--no-edit", a.head);
    resolve(c.path, b.head, "moved/new", "两边都要\n");
    release(c.id);
    await until("真解掉了：开工", () => hasStarted(d));
    assert.deepEqual(await phases(c.id), ["ended", "resolved"]);
    assert.equal(git(p.path(d), "show", "HEAD:moved/new"), "两边都要");
    console.log("✓ C7 几方合在一起才冲突：叫最后那条，合在一起合得来才算解掉");
  }

  // ── C8 ──
  {
    const p = await project();
    const { a, b, d } = await pair(p);
    const broken = await prerequisiteStart(p.repo, await row(d), [
      { task: await row(a), commit: git(p.path(a), "rev-parse", "HEAD") }, { task: await row(b), commit: "1".repeat(40) }]);
    assert.equal(broken.ok, false);
    if (!broken.ok) {
      assert.equal(broken.conflict, undefined, "git 出错不是冲突");
      assert.match(broken.reason, /没算出来/);
    }
    assert.equal((await ledger(b)).length, 0);
    assert.ok(await holdForPrerequisites(await row(d), { source: "run" }), "真冲突照常叫醒");
    await until("真冲突", () => asked(b).length === 1);
    console.log("✓ C8 没算出来的不当冲突");
  }

  // ── C9 ──
  {
    const p = await project();
    const a = await p.task("a");
    const ws = await p.finish(a, "same.txt", "任务的写法\n");
    started.push(a);
    /** 排着没送出去的这会儿，目标分支动成 `value`。 */
    const queued = async (value: string) => {
      commit(p.repo, "same.txt", `main ${Math.random()}\n`);
      const turn = runs.claimOwnTurn(a)!;
      const opened = await openConflictHandoff({ taskId: a, kind: "prerequisite", sourceCommit: ws.head, files: ["same.txt"], prompt: "需要你解冲突",
        others: [{ kind: "target", id: "branch:main", name: "main", branch: "main", commit: git(p.repo, "rev-parse", "main") }] });
      deliverConflictHandoff(opened!);
      commit(p.repo, "same.txt", value);
      runs.releaseTurn(a, turn);
      return opened!.id;
    };
    const gone = await queued("任务的写法\n");
    await until("冲突没了：作废", async () => !(await ledger(a)).some((entry) => entry.id === gone));
    await quiet(a);
    assert.equal(asked(a).length, 0, "不白叫一轮");
    const still = await queued("main 又一种写法\n");
    await until("还冲突：照送", () => asked(a).length === 1);
    const entry = (await ledger(a)).find((item) => item.id === still)!;
    assert.equal(entry.others[0]!.commit, git(p.repo, "rev-parse", "main"), "账上换成此刻的目标分支");
    console.log("✓ C9 排着的时候目标分支动了：冲突没了不叫，还在就按现在的来");
  }
  console.log("prerequisite conflict: ok");
} finally {
  await teardown();
}
