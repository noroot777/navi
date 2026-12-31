import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, inArray } from "drizzle-orm";
import type { HandoffManifest } from "../src/handoff-types.js";
import { releaseTmpDb } from "./tmp-db.js";

const root = mkdtempSync(join(tmpdir(), "navi-discussion-handoff-"));
process.env.NAVI_DB = join(root, "ash.db");
process.env.NAVI_RUNS_DIR = join(root, "runs");
process.env.NAVI_UPLOADS_DIR = join(root, "uploads");
process.env.HOME = process.env.USERPROFILE = join(root, "home");
mkdirSync(process.env.HOME);
try {
  const { db, ensureSchema } = await import("../src/db/index.js");
  const { projects, tasks, sessions, freeReviewDebates: talks, freeReviewDebateTurns: turns } = await import("../src/db/schema.js");
  const { collectFreeWorkflow } = await import("../src/handoff-collect.js");
  const { manifestTask } = await import("../src/handoff-manifest-task.js");
  const { importHandoff } = await import("../src/handoff-import.js");
  const { discussionViews } = await import("../src/discussion.js");
  const { discussionResultsFor } = await import("../src/discussion-result.js");
  const { backgroundCopiesOf, dirOf } = await import("../src/discussion-background.js");
  const { discussionUploadTexts } = await import("../src/handoff-discussions.js");
  await ensureSchema();
  const stamp = "2026-10-01T00:00:00.000Z";
  const later = "2026-10-02T00:00:00.000Z";
  const taskId = "discussion-transfer";
  for (const id of ["machine-a", "machine-b"]) {
    mkdirSync(join(root, id));
    await db.insert(projects).values({ id, name: id, repoPath: join(root, id), createdAt: stamp });
  }
  const [task] = await db.insert(tasks).values({
    id: taskId, projectId: "machine-a", title: "先讨论", body: "", agentType: "claude",
    status: "done", workflowMode: "free", useWorktree: false, createdAt: stamp, updatedAt: stamp,
  }).returning();
  const guests = ["left", "right"].map((guestId, i) => ({
    agentType: "claude", guestId, host: false, label: guestId, executorId: null, model: "model-" + i, reasoningEffort: null,
  }));
  const base = {
    taskId, kind: "discussion", runId: "", roundId: "", round: 0, status: "finished", startedAt: stamp,
    updatedAt: stamp, finishedAt: stamp, topic: "保留哪些意见", participants: JSON.stringify(guests),
    untilAgreed: true, exchanges: 0, currentSeq: 4, outcome: "agreed",
  };
  const file = "claude-executor.md";
  await db.insert(talks).values([
    { ...base, id: "pair", background: JSON.stringify([
      { agentType: "claude", sessionId: "executor", role: "single", path: join(root, "source", file) },
      { agentType: "codex", sessionId: "missing", role: "single", path: null },
    ]) },
    { ...base, id: "stopped", status: "failed", outcome: null, currentSeq: 1, startedAt: later,
      updatedAt: later, finishedAt: later, endedNote: "第一段起跑失败" },
    { ...base, id: "review", kind: "review", roundId: "other", runId: "review-run", round: 1 },
  ]);
  const segments = ["第一轮左", "第一轮右", "左方最终意见", "右方最终意见"].map((statement, i) => ({
    id: "segment-" + i, debateId: "pair", seq: i + 1, side: guests[i % 2].guestId, summary: "摘要" + i,
    statement, agreed: i < 2 ? null : true, status: "done", startedAt: stamp, endedAt: stamp,
  }));
  await db.insert(turns).values([...segments, { ...segments[0], id: "review-turn", debateId: "review" }]);
  const oldViews = await discussionViews(taskId);
  const result = await discussionResultsFor(taskId);
  assert.ok(result);
  assert.match(result.text, /左方最终意见[\s\S]*右方最终意见/);
  assert.doesNotMatch(result.text, /第一轮/);
  await db.update(talks).set({ status: "running" }).where(eq(talks.id, "stopped"));
  await assert.rejects(collectFreeWorkflow(taskId), /讨论尚未结束/);
  await db.update(talks).set({ status: "failed" }).where(eq(talks.id, "stopped"));
  const freeWorkflow = await collectFreeWorkflow(taskId);
  assert.deepEqual(freeWorkflow.discussions?.map(t => t.id), ["pair", "stopped"]);
  assert.equal(freeWorkflow.state, null);
  assert.equal(freeWorkflow.runs.length, 0);
  assert.equal(freeWorkflow.discussions![0].background[0].path, file);
  const manifest: HandoffManifest = {
    version: 1, sourceHost: "A", sourceFingerprint: "a".repeat(64), targetProjectId: "machine-b",
    transferId: "transfer-out", autoResume: false, sourceWorkspace: null, git: null, files: [],
    task: await manifestTask({ ...task, model: "model-0" }),
    sessions: [], freeWorkflow,
  };
  const send = (m: HandoffManifest) => importHandoff(JSON.parse(JSON.stringify(m)));
  // 清走源任务，保留同表中无关的审查辩论，模拟对端首次收到没有执行记录的任务。
  await db.delete(turns).where(eq(turns.debateId, "pair"));
  await db.delete(talks).where(inArray(talks.id, ["pair", "stopped"]));
  await db.delete(tasks).where(eq(tasks.id, taskId));
  const malformed = structuredClone(manifest);
  malformed.freeWorkflow!.discussions![0].background[0].path = "../private.md";
  await assert.rejects(send(malformed), /讨论记录/);
  const conflict = structuredClone(manifest);
  conflict.freeWorkflow!.discussions![0].turns[3].id = "review-turn";
  await assert.rejects(send(conflict), /回滚/);
  assert.deepEqual(await discussionViews(taskId), []);
  assert.deepEqual(await db.select().from(tasks).where(eq(tasks.id, taskId)), []);
  assert.equal((await db.select().from(turns)).length, 1);
  await send(manifest);
  assert.deepEqual(await discussionViews(taskId), oldViews);
  assert.deepEqual(await discussionResultsFor(taskId), result);
  assert.deepEqual(await backgroundCopiesOf(taskId, "executor"), [join(dirOf(taskId, "pair"), "background", file)]);
  assert.equal((await send(manifest)).idempotent, true);
  assert.deepEqual(await collectFreeWorkflow(taskId), freeWorkflow);

  // 持有机又谈了一场，删掉中止场。可续的执行会话已读第一场，重建的上下文应收到全部。
  const [executor, rebuilt] = await db.insert(sessions).values(["executor", "rebuilt"].map(id => ({
    taskId, id, role: "single", agentType: "claude", executor: "claude", cliSessionId: "cli-" + id,
    discussionReceipts: result.pending, startedAt: stamp, endedAt: stamp,
  }))).returning();
  const back = "b".repeat(64);
  const archive = () => db.update(tasks).set({
    handoff: JSON.stringify({ direction: "out", pending: false, peerFp: back }),
  }).where(eq(tasks.id, taskId));
  await archive();
  const next = structuredClone(freeWorkflow.discussions![0]);
  const sourcePath = join(root, "other-uploads", "note.txt");
  Object.assign(next, { id: "second", startedAt: later, updatedAt: later, finishedAt: later, outcome: "rounds",
    topic: "第二场", attachments: JSON.stringify([sourcePath]), background: [], exchanges: 2, untilAgreed: false });
  next.turns.forEach(turn => { turn.id += "-second"; });
  next.turns[3].statement = "请查 " + sourcePath;
  assert.ok(discussionUploadTexts([next]).includes(next.turns[3].statement));
  const returned: HandoffManifest = {
    ...manifest, sourceHost: "B", sourceFingerprint: back, targetProjectId: "machine-a", transferId: "transfer-back",
    sessions: [executor, rebuilt], files: [{ kind: "claude-session", rel: "cli-executor.jsonl", dataBase64: "e30K" }],
    uploads: [{ name: "note.txt", sourcePath, dataBase64: Buffer.from("note").toString("base64") }],
    freeWorkflow: { ...freeWorkflow, discussions: [freeWorkflow.discussions![0], next] },
  };
  const brokenReturn = structuredClone(returned);
  brokenReturn.freeWorkflow!.discussions![1].turns[3].id = "review-turn";
  await assert.rejects(send(brokenReturn), /回滚/);
  assert.deepEqual(await discussionViews(taskId), oldViews);
  assert.deepEqual(await discussionResultsFor(taskId), result);
  await send(returned);
  const views = await discussionViews(taskId);
  assert.deepEqual(views.map(t => t.id), ["pair", "second"]);
  const [localFile] = views[1].attachments;
  assert.notEqual(localFile, sourcePath);
  assert.equal(readFileSync(localFile, "utf8"), "note");
  const session = async (id: string) => (await db.select().from(sessions).where(eq(sessions.id, id)))[0];
  const kept = await session("executor");
  assert.equal(kept.discussionReceipts, result.pending);
  const unread = await discussionResultsFor(taskId, kept.discussionReceipts);
  assert.ok(unread?.text.includes("请查 " + localFile));
  assert.doesNotMatch(unread!.text, /保留哪些意见/);
  assert.equal(await discussionResultsFor(taskId, unread!.pending), null);
  const fresh = await session("rebuilt");
  assert.equal(fresh.discussionReceipts, null);
  assert.match((await discussionResultsFor(taskId, fresh.discussionReceipts))!.text, /保留哪些意见[\s\S]*第二场/);

  // 老清单没这项，和新版明确传空数组语义不同。
  await archive();
  await send({ ...returned, transferId: "legacy", freeWorkflow: null });
  assert.deepEqual(await discussionViews(taskId), views);
  await archive();
  await send({ ...returned, transferId: "deleted", freeWorkflow: { ...freeWorkflow, discussions: [] } });
  assert.deepEqual((await collectFreeWorkflow(taskId)).discussions, []);
  assert.equal(await discussionResultsFor(taskId), null);
  assert.deepEqual((await db.select().from(turns)).map(t => t.id), ["review-turn"]);
  assert.deepEqual((await db.select().from(talks)).map(t => t.id), ["review"]);
  console.log("discussion-handoff: export, import, return, receipts, rollback, attachments and legacy manifests passed");
} finally {
  await releaseTmpDb();
  rmSync(root, { recursive: true, force: true });
}
