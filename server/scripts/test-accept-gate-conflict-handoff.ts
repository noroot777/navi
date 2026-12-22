// 设了「合并预览」门禁的项目撞冲突：验收台那一行、验收被基准拦下、用户点「让它解」，说的是同一份冲突、走的是同一份
// 交接（src/accept-conflict.ts 登记、conflict-delivery.ts 送、conflict-settle.ts 定论）。
//
// 钉四件事：
// ① 门禁状态把冲突**结构化**带出来（baselineIssue：哪条目标分支、哪些文件），交到哪一步了在任务自己那一格
//    （Task.mergeConflict）；
// ② 点「验收通过」被基准拦下就登记交接，一次门禁都不跑、目标分支不动；这时再点「让它解」还是那一份，不叫第二次；
// ③ **登记意图不算送到**：排着的时候报 queued；起跑前被撤回（这里是排队期间任务被归档）就报 failed 并带原因，
//    出路回到「再交一次」；送到了报 working，那一轮结束冲突还在报 ended；定论之后迟到的回执不翻盘；
// ④ 任务一提交（分支头变了）上一次交接就不再对得上：仍冲突回到「还没交」，解掉了这一格就没了。
// 没有冲突、已验收时一律拒绝，并说清为什么；没设前置命令的项目一样能用。
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { releaseTmpDb } from "./tmp-db.js";

const { baselineHarness } = await import("./accept-gate-baseline-fixture.js");
const h = await baselineHarness("navi-gate-conflict-handoff-");
const { root, git, db, tasks, acceptTask, acceptGateState, runs, commitOnMain, fixture, taskRow } = h;
const { activeConflictHandoff, moveConflictHandoff } = await import("../src/conflict-ledger.js");
const { settleConflictHandoff } = await import("../src/conflict-settle.js");
const { refreshMergeCheck } = await import("../src/merge-conflict-watch.js");
const { mountMergeConflictRoutes } = await import("../src/merge-conflict-handoff.js");
const { mergeConflictViews } = await import("../src/merge-conflict-view.js");
const { claimOwnTurn, isTurnClaimed, releaseTurn } = await import("../src/turn-lock.js");
const wait = async (what: string, cond: () => boolean | Promise<boolean>) => {
  for (const until = Date.now() + 10_000; Date.now() < until; await new Promise((resolve) => setTimeout(resolve, 10))) if (await cond()) return;
  assert.fail(`等不到：${what}`);
};
const view = async (taskId: string) => (await mergeConflictViews([await taskRow(taskId)])).get(taskId) ?? null;
const api = new Hono();
mountMergeConflictRoutes(api);
const post = async (taskId: string) => {
  const response = await api.request(`/tasks/${taskId}/merge-conflict/handoff`, { method: "POST" });
  return { status: response.status, body: await response.json() as { ok?: boolean; error?: string; message?: string } };
};
const archived = (taskId: string, value: boolean) => db.update(tasks).set({ archived: value }).where(eq(tasks.id, taskId));

try {
  // ① + ②：预演冲突 → 结构化带出 → 验收被拦、交给任务，门禁没跑、main 没动。
  const sample = await fixture("handoff-conflict", { baseline: "merge_preview" });
  await db.update(tasks).set({ status: "done" }).where(eq(tasks.id, sample.taskId));
  writeFileSync(join(sample.cwd, "api.js"), "exports.onDelivered = () => 'task';\n");
  git(sample.cwd, "commit", "-am", "task edits api");
  commitOnMain(sample.repo, "api.js", "exports.onDelivered = () => 'main';\n", "main edits api");
  const mainBefore = git(sample.repo, "rev-parse", "main");
  assert.deepEqual((await acceptGateState(sample.taskId)).baselineIssue, { reason: "merge_conflict", targetBranch: "main", conflictFiles: ["api.js"] });
  await refreshMergeCheck(sample.taskId);
  assert.deepEqual(await view(sample.taskId), { targetBranch: "main", conflictFiles: ["api.js"], handoff: null });

  // 排队期间被撤回（任务归档了）：一个字没送到，报 failed 并带原因。
  const held = claimOwnTurn(sample.taskId);
  assert.ok(held, "测试要先占住回合");
  const handed = await post(sample.taskId);
  assert.equal(handed.status, 200, JSON.stringify(handed.body));
  assert.match(handed.body.message ?? "", /解冲突/);
  assert.equal((await view(sample.taskId))?.handoff?.state, "queued", "排进队列不等于送到");
  assert.equal((await post(sample.taskId)).status, 200, "再点还是那一份");
  await archived(sample.taskId, true);
  releaseTurn(sample.taskId, held!);
  await wait("那条交接收场", async () => !isTurnClaimed(sample.taskId) && !(await activeConflictHandoff(sample.taskId)));
  await archived(sample.taskId, false);
  assert.equal((await view(sample.taskId))?.handoff?.state, "failed");
  assert.match((await view(sample.taskId))?.handoff?.note ?? "", /撤回/);

  // 再走验收那条路：被基准拦下，登记的是同一本账。真执行器在用例里起不来（agent-spawn-guard），所以投递一起来就失败。
  const refused = await acceptTask(sample.taskId);
  assert.equal(refused.accepted, false);
  if (!refused.accepted) {
    assert.equal(refused.reason, "merge_conflict");
    assert.equal(refused.conflictHandoff?.notified, true);
  }
  assert.equal((await runs(sample.taskId)).length, 0, "交接不跑门禁");
  assert.equal(git(sample.repo, "rev-parse", "main"), mainBefore, "目标分支一动不动");
  await wait("验收那次的交接收场", async () => {
    // 开机挂的那几路结算（conflict-recovery.ts）这里没挂，自己推一下。
    if (!isTurnClaimed(sample.taskId)) await settleConflictHandoff(sample.taskId);
    return !isTurnClaimed(sample.taskId) && !(await activeConflictHandoff(sample.taskId));
  });
  await db.update(tasks).set({ status: "done" }).where(eq(tasks.id, sample.taskId));

  // ③ 送到了（直接落账）：在解 = working；那一轮结束冲突还在 = ended；迟到的失败不翻盘。
  const again = claimOwnTurn(sample.taskId);
  assert.ok(again);
  assert.equal((await post(sample.taskId)).status, 200, "没解掉的那份可以再交一次");
  const row = (await activeConflictHandoff(sample.taskId))!;
  await moveConflictHandoff(row.id, ["queued"], { phase: "delivered" });
  assert.equal((await view(sample.taskId))?.handoff?.state, "working");
  await settleConflictHandoff(sample.taskId);
  assert.equal((await view(sample.taskId))?.handoff?.state, "working", "回合还占着：没结束");
  releaseTurn(sample.taskId, again!);
  await wait("排着的那条让开", () => !isTurnClaimed(sample.taskId));
  await settleConflictHandoff(sample.taskId);
  assert.equal((await view(sample.taskId))?.handoff?.state, "ended", "那一轮跑完冲突还在，不能还说「正在解决」");
  assert.equal(await moveConflictHandoff(row.id, ["queued", "delivering"], { phase: "failed", note: "迟到的失败" }), null, "定论之后不翻盘");

  // ④ 任务又提交了：上一次交接对不上，仍冲突就回到「还没交」。
  writeFileSync(join(sample.cwd, "note.txt"), "still conflicting\n");
  git(sample.cwd, "add", "-A");
  git(sample.cwd, "commit", "-m", "task commits again");
  await refreshMergeCheck(sample.taskId);
  assert.deepEqual(await view(sample.taskId), { targetBranch: "main", conflictFiles: ["api.js"], handoff: null });

  // 把冲突解掉之后就没有这一格了，再按也会被拒。
  git(sample.cwd, "merge", "-X", "theirs", "--no-edit", "main");
  assert.equal((await acceptGateState(sample.taskId)).baselineIssue ?? null, null);
  const none = await post(sample.taskId);
  assert.equal(none.status, 409);
  assert.match(none.body.error ?? "", /已经没有冲突了/);
  assert.equal(await view(sample.taskId), null);

  // 已验收的不再交。
  await db.update(tasks).set({ stage: "accepted" }).where(eq(tasks.id, sample.taskId));
  assert.match((await post(sample.taskId)).body.error ?? "", /已经验收过了/);

  // 没设前置命令的项目一样判、一样能点。
  const bare = await fixture("handoff-no-command", { baseline: "merge_preview" });
  await db.update(h.projects).set({ acceptGateCommand: null }).where(eq(h.projects.id, bare.projectId));
  await db.update(tasks).set({ status: "done" }).where(eq(tasks.id, bare.taskId));
  assert.match((await post(bare.taskId)).body.error ?? "", /已经没有冲突了/);

  console.log(JSON.stringify({ structured: true, queued: true, withdrawnFails: true, acceptSameLedger: true, deliveredWorking: true, endedRetry: true, rejudged: true, resolved: true, accepted: true, noCommand: true }));
} finally {
  await releaseTmpDb();
  rmSync(root, { recursive: true, force: true });
}
