import { execFileSync, spawnSync } from "node:child_process";
import { tsxLoaderUrl } from "./tsx-loader.js";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { eq, inArray } from "drizzle-orm";
import type { HandoffManifest } from "../src/handoff-types.js";
import { releaseTmpDb } from "./tmp-db.js";

const root = mkdtempSync(join(tmpdir(), "navi-discussion-handoff-"));
process.env.NAVI_TEST_NO_MODEL_PROBE = "1";
process.env.NAVI_DB = join(root, "ash.db");
process.env.NAVI_RUNS_DIR = join(root, "runs");
process.env.NAVI_UPLOADS_DIR = join(root, "uploads");
process.env.HOME = process.env.USERPROFILE = join(root, "home");
mkdirSync(process.env.HOME);
try {
  const { db, dbClient, ensureSchema } = await import("../src/db/index.js");
  const { projects, tasks, sessions, freeReviewDebates: talks, freeReviewDebateTurns: turns,
    handoffDiscussionInstalls: installs } = await import("../src/db/schema.js");
  const { collectFreeWorkflow, collectRunArtifacts, collectRunArtifactTexts } = await import("../src/handoff-collect.js");
  const { manifestTask } = await import("../src/handoff-manifest-task.js");
  const { importHandoff } = await import("../src/handoff-import.js");
  const { discussionViews } = await import("../src/discussion.js");
  const { discussionResultsFor } = await import("../src/discussion-result.js");
  const { backgroundCopiesOf, dirOf, writeSpokenRecord } = await import("../src/discussion-background.js");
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
  const background = join(dirOf(taskId, "pair"), "background", file);
  mkdirSync(dirname(background), { recursive: true });
  writeFileSync(background, "原始只读背景", { mode: 0o444 });
  const speak = (id: string, statement: string) => writeSpokenRecord(taskId, id, "4", [{ seq: 1, speaker: "左", statement }]);
  const spoken = (await speak("pair", "原始只读发言"))!;
  const stopped = (await speak("stopped", "DELETED_PRIVATE"))!;
  const check = (path: string, text: string) => {
    assert.equal(statSync(path).mode & 0o222, 0, path);
    assert.ok(readFileSync(path, "utf8").includes(text), path);
  };
  const originalFiles = () => {
    check(background, "原始只读背景");
    check(spoken, "原始只读发言");
    check(stopped, "DELETED_PRIVATE");
  };
  const files = await collectRunArtifacts(taskId, []);
  assert.equal(files.length, 3);
  const marker = async () => JSON.parse((await db.select().from(tasks).where(eq(tasks.id, taskId)))[0].handoff ?? "null");
  // 文件已经换到正式路径，真正的 SQLite 事务尚未开始。在这一刻插入并发请求或落库故障。
  async function beforeCommit<T>(run: () => Promise<T>, interrupt: () => Promise<void>) {
    const transaction = db.transaction;
    let hit = false;
    db.transaction = async function (...args) {
      const [entry] = await db.select().from(installs).where(eq(installs.taskId, taskId));
      if (!hit && entry?.phase === "switching") {
        hit = true;
        await interrupt();
      }
      return transaction.apply(db, args);
    } as typeof transaction;
    try { return await run(); } finally {
      db.transaction = transaction;
      assert.ok(hit, "未到达快照提交边界");
      assert.deepEqual(await db.select().from(installs), []);
    }
  }
  const { exportHandoff, preflightHandoff } = await import("../src/handoff.js");
  const { api, makeRepo, pairWithPeer, startFakePeer, startPeer } = await import("./handoff-test-utils.js");
  const { discussionVersion } = await import("../src/handoff-discussion-protocol.js");
  const oldPing = { ok: true, service: "navi", host: "old", projects: [] };
  const options = { autoResume: false, ignoreCapabilityGaps: true };
  const legacyPosts: HandoffManifest[] = [];
  const legacy = await startFakePeer({
    host: "old", upstream: "", project: { id: "old", name: "old", repoPath: root },
    onImport(ctx) {
      const m = JSON.parse(ctx.body.toString());
      legacyPosts.push(m);
      ctx.reply(200, { ok: true, taskId: m.task.id });
    },
  });
  try {
    const toOld = { ...options, targetUrl: legacy.url, targetProjectId: "old" };
    await assert.rejects(preflightHandoff(taskId, legacy.url), /升级/);
    await assert.rejects(exportHandoff(taskId, toOld), /升级/);
    assert.equal(legacyPosts.length, 0);
    assert.equal(await marker(), null);
    const plain = "no-discussion";
    await db.insert(tasks).values({ ...task, id: plain });
    assert.ok((await exportHandoff(plain, toOld)).ok);
    assert.equal(legacyPosts[0].version, 1);
    const previous = { ...JSON.parse((await db.select().from(tasks).where(eq(tasks.id, plain)))[0].handoff!) };
    assert.equal(discussionVersion(oldPing, previous, 0), 1);
    delete previous.discussionSync;
    for (const direction of ["in", "returned", "out"]) {
      const unknown = { ...previous, direction, pending: direction === "out" };
      assert.throws(() => discussionVersion(oldPing, unknown, 0), /升级/);
      assert.equal(discussionVersion({ ...oldPing, discussionSnapshots: true }, unknown, 0), 2);
    }
    await db.update(tasks).set({ handoff: JSON.stringify({ ...previous, direction: "returned" }) }).where(eq(tasks.id, plain));
    await assert.rejects(preflightHandoff(plain, legacy.url), /升级/);
    await assert.rejects(exportHandoff(plain, toOld), /升级/);
    assert.equal(legacyPosts.length, 1);
  } finally { await legacy.close(); }

  // A 的真实移回路由，用响应过滤器模拟升级前的握手和被网关截掉的确认。
  const { mountHandoffRoutes } = await import("../src/handoff-routes.js");
  const { Hono } = await import("hono");
  const { serve } = await import("@hono/node-server");
  const app = new Hono().basePath("/api");
  mountHandoffRoutes(app);
  const { mountTaskDeleteRoutes } = await import("../src/task-delete-routes.js");
  const { mountProjectRoutes } = await import("../src/project-routes.js");
  mountTaskDeleteRoutes(app);
  mountProjectRoutes(app);
  let legacyPing = true;
  const receipts: string[] = [];
  const server = serve({
    hostname: "127.0.0.1", port: 0,
    fetch: async req => {
      const response = await app.fetch(req);
      if (!response.ok) return response;
      const data = await response.json();
      if (legacyPing && req.url.endsWith("/return/ping")) delete data.discussionSnapshots;
      if (req.url.endsWith("/return/import")) {
        receipts.push(data.discussionReceipt);
        if (receipts.length === 1) delete data.discussionReceipt;
        if (receipts.length === 2) data.discussionReceipt = "wrong";
      }
      return Response.json(data);
    },
  });
  await new Promise(resolve => server.once("listening", resolve));
  const machineA = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const children: import("node:child_process").ChildProcess[] = [];
  try {
    const runsB = join(root, "runs-b");
    const envB = {
      NAVI_DB: join(root, "b.db"), NAVI_RUNS_DIR: runsB, NAVI_UPLOADS_DIR: join(root, "uploads-b"),
    };
    const machineB = await startPeer(envB, child => children.push(child));
    const projectB = await api<{ id: string }>(machineB, "/projects", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "B", repoPath: makeRepo(join(root, "repo-b")) }),
    });
    await pairWithPeer(machineB);
    const sendToB = () => exportHandoff(taskId, { ...options, targetUrl: machineB, targetProjectId: projectB.id });
    const sendBack = () => api(machineB, `/tasks/${taskId}/handoff`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...options, targetUrl: machineA, targetProjectId: "machine-a" }),
    });
    // 隔离进程加载 B 的临时库和 runs，直接调用业务删除，与接力往返用同一份真实存档。
    const removeOnB = (id: string, upgraded = false) => execFileSync(process.execPath, ["--import", tsxLoaderUrl(), "--input-type=module", "-e", `
      import { deleteDiscussion } from "./src/discussion-delete.ts";
      import { dbClient } from "./src/db/index.ts";
      import { disputeOpenSettled } from "./src/dispute-open-sync.ts";
      const taskId = process.argv[1];
      try {
        if (process.argv[3] === "legacy") {
          await dbClient.execute({sql: "UPDATE tasks SET handoff=json_remove(handoff, '$.discussionSync', '$.discussionReceipt') WHERE id=?", args: [taskId]});
        }
        await deleteDiscussion(taskId, process.argv[2]);
        await disputeOpenSettled(process.argv[1]);
      } finally { dbClient.close(); }
    `, taskId, id, upgraded ? "legacy" : "current"], { cwd: join(import.meta.dirname, ".."), env: { ...process.env, ...envB } });
    await sendToB();
    check(join(runsB, taskId, "discussions", "pair", "background", file), "原始只读背景");
    check(join(runsB, taskId, "discussions", "pair", "spoken-before-4.md"), "原始只读发言");
    await assert.rejects(sendBack(), /升级/);
    assert.equal(receipts.length, 0);
    assert.equal((await marker()).direction, "out");
    legacyPing = false;
    // 强制 UPDATE 未命中，旧档和源机持有权都保留，不能凭讨论摘要收口。
    await dbClient.execute(`CREATE TRIGGER miss_archive BEFORE UPDATE OF handoff ON tasks
      WHEN OLD.id = 'discussion-transfer' BEGIN SELECT RAISE(IGNORE); END`);
    try { await assert.rejects(sendBack(), /移回存档已删除或变更/); }
    finally { await dbClient.execute("DROP TRIGGER miss_archive"); }
    assert.equal(receipts.length, 0);
    assert.equal((await marker()).direction, "out");
    assert.equal((await api<{ handoff: { direction: string } }>(machineB, "/tasks/" + taskId)).handoff.direction, "in");
    originalFiles();
    const parent = "archive-parent";
    await db.insert(tasks).values({ ...task, id: parent });
    await db.update(tasks).set({ parentId: parent }).where(eq(tasks.id, taskId));
    await beforeCommit(() => assert.rejects(sendBack(), /未确认完整接收/), async () => {
      for (const path of ["tasks/" + taskId, "tasks/" + parent, "projects/machine-a"]) {
        const response = await fetch(machineA + "/api/" + path, { method: "DELETE", signal: AbortSignal.timeout(5000) });
        assert.equal(response.status, 409, path);
        assert.match(await response.text(), /接力/);
      }
    });
    await db.update(tasks).set({ parentId: null }).where(eq(tasks.id, taskId));
    assert.equal((await fetch(machineA + "/api/tasks/" + parent, { method: "DELETE" })).status, 200);
    assert.deepEqual(await discussionViews(taskId), oldViews);
    console.log("signed return: missed UPDATE refused, holder retained, concurrent task/parent/project DELETE blocked");
    originalFiles();
    assert.equal((await marker()).direction, "returned");
    assert.equal((await api<{ handoff: { pending: boolean } }>(machineB, "/tasks/" + taskId)).handoff.pending, true);
    await assert.rejects(sendBack(), /未确认完整接收/);
    await sendBack();
    assert.equal(receipts.length, 3);
    assert.ok(receipts[0] && receipts.every(r => r === receipts[0]));
    assert.deepEqual(await discussionResultsFor(taskId), result);
    await sendToB();
    removeOnB("stopped");
    await sendBack();
    assert.equal(existsSync(dirname(stopped)), false);
    assert.deepEqual((await discussionViews(taskId)).map(d => d.id), ["pair"]);
    check(spoken, "原始只读发言");
    assert.equal((await collectRunArtifacts(taskId, [])).length, 2);
    await sendToB();
    removeOnB("pair", true);
    const afterDelete = await api<{ handoff: { discussionSync?: string; discussionReceipt?: string } }>(machineB, "/tasks/" + taskId);
    assert.equal(afterDelete.handoff.discussionReceipt, undefined);
    assert.equal(afterDelete.handoff.discussionSync, "required");
    legacyPing = true;
    await assert.rejects(sendBack(), /升级/);
    legacyPing = false;
    await sendBack();
    assert.deepEqual(await discussionViews(taskId), []);
    assert.equal(existsSync(dirname(spoken)), false);
    assert.deepEqual(await collectRunArtifacts(taskId, []), []);
    assert.match(receipts.at(-1)!, /^0:/);
    assert.equal(discussionVersion(oldPing, await marker(), 0), 1);
    console.log("A→B→A: signed HTTP, read-only files, legacy gates, missing/wrong receipts, replay, partial and full deletion passed");

    // 同一临时库的不同任务分别死在切换后、提交后。真正重新启动工作服务，只在它 ready 后取回状态。
    const { localIdentity } = await import("../src/handoff-identity.js");
    const { fetchPeer } = await import("../src/handoff-peer-client.js");
    const envC = {
      NAVI_DB: join(root, "crash.db"), NAVI_RUNS_DIR: join(root, "runs-crash"), NAVI_UPLOADS_DIR: join(root, "uploads-crash"),
    };
    const probes: { m: HandoffManifest; fresh: boolean; committed: boolean; deleted: boolean }[] = [];
    for (const operation of ["fresh", "update", "delete"]) {
      for (const committed of [false, true]) {
        const id = "crash-" + operation + (committed ? "-after" : "-before");
        const pair = structuredClone(freeWorkflow.discussions![0]);
        pair.id = id;
        for (const turn of pair.turns) turn.id += "-" + id;
        const original: HandoffManifest = {
          version: 2, targetProjectId: "recover", transferId: "initial-" + id, autoResume: false, git: null,
          sourceHost: "A", sourceFingerprint: localIdentity().fingerprint, sourceWorkspace: null, sessions: [],
          task: { ...await manifestTask(task), id }, freeWorkflow: { ...freeWorkflow, discussions: [pair] },
          files: files.filter(f => f.rel.includes("/pair/")).map(f => ({ ...f, rel: f.rel.replace("/pair/", "/" + id + "/") })),
        };
        const m = structuredClone(original);
        m.transferId = "incoming-" + id;
        const deleted = operation === "delete";
        if (deleted) {
          m.freeWorkflow!.discussions = [];
          m.files = [];
        } else {
          m.freeWorkflow!.discussions![0].topic = "NEW_TOPIC";
          for (const f of m.files) f.dataBase64 = Buffer.from("NEW_CONTENT").toString("base64");
        }
        const fresh = operation === "fresh";
        const fixture = join(root, "crash.json");
        writeFileSync(fixture, JSON.stringify({ original, m, fresh, committed, repoPath: join(root, "machine-a") }));
        const killed = spawnSync(process.execPath, ["--import", tsxLoaderUrl(), "--input-type=module", "-e", `
          import { readFileSync, writeSync } from "node:fs";
          import { eq } from "drizzle-orm";
          import { db, ensureSchema } from "./src/db/index.ts";
          import { projects, tasks, handoffDiscussionInstalls as installs } from "./src/db/schema.ts";
          import { importHandoff } from "./src/handoff-import.ts";
          const { original, m, fresh, committed, repoPath } = JSON.parse(readFileSync(process.argv[1], "utf8"));
          await ensureSchema();
          await db.insert(projects).values({ id: "recover", name: "test", createdAt: m.task.createdAt, repoPath }).onConflictDoNothing();
          if (!fresh) {
            await importHandoff(original);
            const archive = { direction: "out", pending: false, peerFp: m.sourceFingerprint };
            await db.update(tasks).set({ handoff: JSON.stringify(archive) }).where(eq(tasks.id, m.task.id));
          }
          const transaction = db.transaction.bind(db);
          db.transaction = async (...args) => {
            const [log] = await db.select().from(installs).where(eq(installs.taskId, m.task.id));
            if (log?.phase !== "switching") return transaction(...args);
            if (committed) await transaction(...args);
            writeSync(1, "kill-at-boundary");
            process.kill(process.pid, "SIGKILL");
          };
          await importHandoff(m);
        `, fixture], { cwd: join(import.meta.dirname, ".."), env: { ...process.env, ...envC }, encoding: "utf8", timeout: 30000 });
        assert.ok(killed.stdout?.includes("kill-at-boundary"), killed.stderr || String(killed.error));
        assert.notEqual(killed.status, 0);
        const path = join(envC.NAVI_RUNS_DIR, id, "discussions", id, "background", file);
        if (deleted) assert.equal(existsSync(path), false);
        else check(path, "NEW_CONTENT");
        probes.push({ m, fresh, deleted, committed });
      }
    }
    const restarted = await startPeer(envC, child => children.push(child));
    await pairWithPeer(restarted);
    const leftovers = () => readdirSync(envC.NAVI_RUNS_DIR).filter(name => name.startsWith(".handoff-discussions-"));
    assert.deepEqual(leftovers(), []);
    for (const { m, fresh, deleted, committed } of probes) {
      const id = m.task.id;
      const dir = join(envC.NAVI_RUNS_DIR, id, "discussions", id);
      const viewUrl = "/tasks/" + id + "/free-workflow";
      if (fresh && !committed) {
        assert.equal((await fetch(restarted + "/api" + viewUrl)).status, 404);
        assert.equal(existsSync(dir), false);
      } else {
        const view = await api<{ discussions: { topic: string }[] }>(restarted, viewUrl);
        if (deleted && committed) {
          assert.deepEqual(view.discussions, []);
          assert.equal(existsSync(dir), false);
        } else {
          assert.equal(view.discussions[0].topic, committed ? "NEW_TOPIC" : base.topic);
          check(join(dir, "background", file), committed ? "NEW_CONTENT" : "原始只读背景");
          check(join(dir, "spoken-before-4.md"), committed ? "NEW_CONTENT" : "原始只读发言");
        }
      }
      const reply = await fetchPeer<{ ok: boolean; idempotent?: boolean; discussionReceipt?: string }>(
        restarted + "/api/handoff/import", { method: "POST", body: JSON.stringify(m) });
      assert.ok(reply.ok && reply.discussionReceipt);
      assert.equal(!!reply.idempotent, committed);
      if (deleted) assert.equal(existsSync(dir), false);
      else check(join(dir, "background", file), "NEW_CONTENT");
    }
    assert.deepEqual(leftovers(), []);
    console.log("discussion snapshots: six SIGKILL cases, server startup recovery, HTTP verification and replay passed");
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    for (const child of children) {
      if (child.exitCode !== null) continue;
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
        child.kill("SIGTERM");
      });
    }
  }
  const manifest: HandoffManifest = {
    version: 1, sourceHost: "A", sourceFingerprint: "a".repeat(64), targetProjectId: "machine-b",
    transferId: "transfer-out", autoResume: false, sourceWorkspace: null, git: null, files,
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
  assert.equal(existsSync(spoken), false);
  const { deleteProjectCascade } = await import("../src/project-delete.js");
  const disposable = "delete-first";
  await db.insert(projects).values({ id: disposable, name: disposable, createdAt: stamp, repoPath: join(root, disposable) });
  const deleting = deleteProjectCascade(disposable);
  await assert.rejects(send({ ...manifest, targetProjectId: disposable }), /正在删除/);
  assert.ok((await deleting).ok);
  await assert.rejects(send({ ...manifest, targetProjectId: disposable }), /目标项目不存在/);
  const [target] = await db.select().from(projects).where(eq(projects.id, manifest.targetProjectId));
  await assert.rejects(beforeCommit(() => send(manifest), async () => {
    check(background, "原始只读背景");
    await db.delete(projects).where(eq(projects.id, target.id));
  }), /目标项目已变更/);
  assert.equal(existsSync(spoken), false);
  assert.deepEqual(await db.select().from(tasks).where(eq(tasks.id, taskId)), []);
  assert.deepEqual(await discussionViews(taskId), []);
  await db.insert(projects).values(target);
  const first = await beforeCommit(() => send(manifest), async () => {
    const blocked = await deleteProjectCascade(target.id);
    assert.ok(!blocked.ok && blocked.status === 409 && /接力/.test(blocked.body.error));
    const response = await app.request("/api/tasks/" + taskId, { method: "DELETE" });
    assert.equal(response.status, 409);
  });
  console.log("first import: project deletion in both orders, missing project rollback and retry passed");
  originalFiles();
  const replay = structuredClone(manifest);
  replay.freeWorkflow!.discussions![0].topic = "重放不能改写已收到的事实";
  replay.files = [];
  assert.ok(first.discussionReceipt);
  assert.equal((await send(replay)).discussionReceipt, first.discussionReceipt);
  originalFiles();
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
    version: 2, sessions: [executor, rebuilt], files: [
      { kind: "claude-session", rel: "cli-executor.jsonl", dataBase64: "e30K" },
      ...files.filter(f => f.rel.includes("/pair/")).map(f => ({ ...f, dataBase64: Buffer.from("更新 " + sourcePath).toString("base64") })),
      { kind: "run-artifact", rel: "discussions/second/spoken-before-4.md", dataBase64: Buffer.from("SECOND").toString("base64") },
    ],
    uploads: [{ name: "note.txt", sourcePath, dataBase64: Buffer.from("note").toString("base64") }],
    freeWorkflow: { ...freeWorkflow, discussions: [freeWorkflow.discussions![0], next] },
  };
  const second = join(dirOf(taskId, "second"), "spoken-before-4.md");
  const [prior] = await db.select().from(tasks).where(eq(tasks.id, taskId));
  for (const change of ["delete", "replace", "move", "project"]) {
    await assert.rejects(beforeCommit(() => send(returned), async () => {
      check(second, "SECOND");
      if (change === "delete") await db.delete(tasks).where(eq(tasks.id, taskId));
      if (change === "replace") await db.update(tasks).set({
        handoff: JSON.stringify({ ...await marker(), transferId: "replacement" }),
      }).where(eq(tasks.id, taskId));
      if (change === "move") await db.update(tasks).set({ projectId: returned.targetProjectId }).where(eq(tasks.id, taskId));
      if (change === "project") await db.update(projects).set({ createdAt: later }).where(eq(projects.id, returned.targetProjectId));
    }), change === "project" ? /目标项目已变更/ : /移回存档已删除或变更/);
    originalFiles();
    assert.equal(existsSync(second), false);
    assert.deepEqual(await discussionViews(taskId), oldViews);
    if (change === "delete") {
      assert.deepEqual(await db.select().from(tasks).where(eq(tasks.id, taskId)), []);
      await db.insert(tasks).values(prior);
    } else {
      const [current] = await db.select().from(tasks).where(eq(tasks.id, taskId));
      assert.equal(current.projectId, change === "move" ? returned.targetProjectId : prior.projectId);
      if (change === "replace") assert.equal((await marker()).transferId, "replacement");
      else assert.equal(current.handoff, prior.handoff);
      await db.update(tasks).set({ handoff: prior.handoff, projectId: prior.projectId }).where(eq(tasks.id, taskId));
      await db.update(projects).set({ createdAt: stamp }).where(eq(projects.id, returned.targetProjectId));
    }
  }
  console.log("return: missing archive, replaced marker, changed task project and replaced project rolled back");
  const incomplete = structuredClone(returned);
  incomplete.files = incomplete.files.filter(f => !f.rel.endsWith(file));
  await assert.rejects(send(incomplete), /缺少背景文件/);
  originalFiles();
  const badFile = structuredClone(returned);
  // 合法的载荷字段，单个文件名超过文件系统长度上限，在其它文件已换入后落盘失败。
  const longName = "x".repeat(300) + ".md";
  badFile.files.push({ kind: "run-artifact", rel: "discussions/second/background/" + longName, dataBase64: "e30K" });
  badFile.freeWorkflow!.discussions![1].background.push({ ...freeWorkflow.discussions![0].background[0], path: longName });
  await assert.rejects(send(badFile), /ENAMETOOLONG/);
  originalFiles();
  assert.equal(existsSync(dirname(second)), false);
  assert.equal((await marker()).direction, "out");
  const brokenReturn = structuredClone(returned);
  brokenReturn.freeWorkflow!.discussions![1].turns[3].id = "review-turn";
  await assert.rejects(send(brokenReturn), /回滚/);
  originalFiles();
  assert.equal(existsSync(dirname(second)), false);
  assert.equal((await marker()).direction, "out");
  assert.deepEqual(await discussionViews(taskId), oldViews);
  assert.deepEqual(await discussionResultsFor(taskId), result);
  await send(returned);
  const views = await discussionViews(taskId);
  assert.deepEqual(views.map(t => t.id), ["pair", "second"]);
  const [localFile] = views[1].attachments;
  check(background, "更新 " + localFile);
  check(spoken, "更新 " + localFile);
  check(second, "SECOND");
  assert.equal(existsSync(dirname(stopped)), false);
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
  await assert.rejects(send({ ...returned, transferId: "missing", freeWorkflow: null }), /缺少讨论快照/);
  await send({ ...returned, version: 1, transferId: "legacy", freeWorkflow: null, files });
  check(spoken, "更新 " + localFile);
  check(second, "SECOND");
  assert.deepEqual(await discussionViews(taskId), views);
  await archive();
  const deleted: HandoffManifest = {
    ...returned, transferId: "deleted", files: [], freeWorkflow: { ...freeWorkflow, discussions: [] },
  };
  const orphan = (await speak("orphan", "DELETED_PRIVATE"))!;
  const unrelated = join(dirname(second), "background", "notes.md");
  mkdirSync(dirname(unrelated), { recursive: true });
  writeFileSync(unrelated, "unrelated");
  assert.ok(!(await collectRunArtifactTexts(taskId, [])).includes("unrelated"));
  await assert.rejects(send({ ...deleted, files }), /不属于清单/);
  check(second, "SECOND");
  await send({ ...deleted, version: 1, files }); // v1 旧采集器可能带回清单之外的残留文件。
  assert.ok(!existsSync(dirname(spoken)) && !existsSync(second));
  assert.equal(readFileSync(unrelated, "utf8"), "unrelated");
  check(orphan, "DELETED_PRIVATE");
  assert.deepEqual(await collectRunArtifacts(taskId, []), []);
  assert.deepEqual(await collectRunArtifactTexts(taskId, []), []);
  assert.deepEqual((await collectFreeWorkflow(taskId)).discussions, []);
  assert.equal(await discussionResultsFor(taskId), null);
  assert.deepEqual((await db.select().from(turns)).map(t => t.id), ["review-turn"]);
  assert.deepEqual((await db.select().from(talks)).map(t => t.id), ["review"]);
  console.log("discussion-handoff: export, import, return, receipts, rollback, attachments and legacy manifests passed");
} finally {
  await releaseTmpDb();
  rmSync(root, { recursive: true, force: true });
}
