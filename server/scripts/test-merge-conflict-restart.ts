// 冲突交接扛得住服务重启（src/conflict-recovery.ts）：两个进程跑同一个库，`seed` 走到半路直接退出（假执行器活过它），
// `resume` 照开机的次序接回来。
//
//  S1 在解：重启后接回那一轮，下游照旧说「正在解」，不再叫第二遍；解完下游自动开工；
//  S2 登记了还没送：重启后送一次、只送一次；
//  S3 送到一半进程没了、会话里没有那句话：不再送第二遍，停下来交给用户；
//  S4 被用户停下的：重启后还是停着，不自动叫；
//  S5 解完欠着重新审查：重启后接着开审。
// 跑：npm -w server run test:merge-conflict
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { tsxLoaderUrl } from "./tsx-loader.js";

const phase = process.argv[2];
if (!phase) {
  const root = mkdtempSync(join(tmpdir(), "navi-conflict-restart-"));
  try {
    for (const name of ["seed", "resume"]) {
      const child = spawnSync(process.execPath, ["--import", tsxLoaderUrl(), fileURLToPath(import.meta.url), name], {
        env: { ...process.env, NAVI_TEST_FIXTURE_ROOT: root }, encoding: "utf8", timeout: 300_000,
      });
      process.stdout.write(child.stdout ?? "");
      process.stderr.write(child.stderr ?? "");
      assert.ifError(child.error);
      assert.equal(child.status, 0, `${name} 阶段失败`);
    }
    console.log("merge conflict restart: ok");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  process.exit(0);
}

const fixture = await import("./prerequisite-fixture.js");
const { db, freeReviewRuns, git, hasStarted, inputsOf, project, release, request, review, schema, sleep, started, until, view } = fixture;
const { eq } = await import("drizzle-orm");
const { conflictHandoffs } = await import("../src/db/schema.js");
const { moveConflictHandoff, openConflictHandoff } = await import("../src/conflict-ledger.js");

const run = (id: string) => request("POST", `/tasks/${id}/run`);
const asked = (id: string) => inputsOf(id).filter((entry) => entry.input.includes("需要你解冲突")).length;
const phaseOf = async (id: string) => (await db.select().from(conflictHandoffs).where(eq(conflictHandoffs.taskId, id))).map((entry) => entry.phase).join();
const head = (path: string) => git(path, "rev-parse", "HEAD");
const resolve = (path: string, ref: string) => {
  try { git(path, "merge", "--no-edit", ref); } catch { /* 冲突就是要它冲突 */ }
  writeFileSync(join(path, "same.txt"), "两边都要\n");
  git(path, "add", "-A");
  git(path, "commit", "-m", "resolve");
};
const CASES = ["s1", "s2", "s3", "s4", "s5"] as const;
const repoOf = (index: number) => join(fixture.root, `p${index + 1}`);
const pathOf = (index: number, suffix: string) => fixture.worktreePathFor(repoOf(index), `p${index + 1}-${suffix}`);

if (phase === "seed") {
  await fixture.setup();
  for (const [index, name] of CASES.entries()) {
    const p = await project();
    const [a, b] = [await p.task("a"), await p.task("b")];
    const d = await p.task("d", { prerequisites: [a, b] });
    await p.finish(a, "same.txt", "一种写法\n");
    await p.finish(b, "same.txt", "另一种写法\n");
    const open = (reviewRunId: string | null = null) => openConflictHandoff({ taskId: b, kind: "prerequisite", sourceCommit: head(p.path(b)),
      others: [{ kind: "task", id: a, name: `「${a}」`, commit: head(p.path(a)) }], files: ["same.txt"],
      prompt: `【下游等着开工 · 需要你解冲突】\n${name}`, reviewRunId });
    if (name === "s1" || name === "s4") {
      await run(d);
      await until("在解", async () => asked(b) === 1 && await phaseOf(b) === "delivered");
      if (name === "s4") {
        await request("POST", `/tasks/${b}/stop`);
        await until("停下", async () => /被你停下了/.test((await view(d)).blocked ?? ""));
      }
      continue;
    }
    const reviewer = name === "s5" ? (await db.insert(schema.reviewerProfiles)
      .values({ id: "rv", name: "细审", agentType: "claude", createdAt: fixture.at, updatedAt: fixture.at } as never).returning())[0]!.id : null;
    const reviewRun = reviewer ? await review(b, "passed", "passed") : null;
    if (reviewRun) await db.update(freeReviewRuns).set({ reviewerId: reviewer }).where(eq(freeReviewRuns.id, reviewRun));
    const opened = await open(reviewRun);
    await run(d);
    if (name === "s3") await moveConflictHandoff(opened!.id, ["queued"], { phase: "delivering" });
    if (name === "s5") {
      resolve(pathOf(index, "b"), head(p.path(a)));
      await moveConflictHandoff(opened!.id, ["queued"], { phase: "delivered" });
      await moveConflictHandoff(opened!.id, ["delivered"], { phase: "review_due" });
    }
  }
  console.log("SEED: 五种半路状态，进程直接退出");
  process.exit(0); // 不收尾：假执行器留着，下一个进程来接
}

await fixture.ensureSchema();
started.push(...CASES.flatMap((_, index) => ["a", "b", "d"].map((suffix) => `p${index + 1}-${suffix}`)));
try {
  const { reattachRunningTasks } = await import("../src/reattach.js");
  await reattachRunningTasks();
  await fixture.startConflictHandoffs(3_600_000);
  await fixture.startPrerequisiteLaunches(3_600_000);
  await until("S2 补送", () => asked("p2-b") === 1);
  await until("S3 停下来", async () => await phaseOf("p3-b") === "ended");
  await until("S5 接着开审", async () => (await db.select().from(freeReviewRuns).where(eq(freeReviewRuns.taskId, "p5-b"))).length === 2);
  for (let index = 0; index < 2; index++) { await fixture.sweepConflictHandoffs(); await fixture.sweepLaunchRequests(); await sleep(400); }

  assert.equal(asked("p1-b"), 1, "S1 在解的不再叫第二遍");
  assert.equal((await view("p1-d")).prerequisites.find((link) => link.taskId === "p1-b")?.step, "resolving");
  resolve(pathOf(0, "b"), head(pathOf(0, "a")));
  release("p1-b");
  await until("S1 解完开工", () => hasStarted("p1-d"));
  assert.equal(asked("p2-b"), 1, "S2 只送一次");
  assert.equal(asked("p3-b"), 0, "S3 说不清送没送到：不再送");
  await until("S3 交给用户", async () => (await view("p3-d")).conflict?.canRetry === true);
  assert.match((await view("p3-d")).blocked ?? "", /说不清送到没有/);
  assert.equal(asked("p4-b"), 1, "S4 停下的不再叫");
  assert.match((await view("p4-d")).blocked ?? "", /被你停下了/);
  assert.equal(await phaseOf("p5-b"), "resolved");
  assert.equal(hasStarted("p5-d"), false, "S5 还没审过：下游不起");
  console.log("✓ S1–S5 重启前后只叫一次、停下的不复活、欠着的审查接着开");
} finally {
  await fixture.teardown();
}
