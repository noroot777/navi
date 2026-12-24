// 讨论起跑的那道边界(duet/turn.ts runTurn):停止、暂停一旦答应了,就再也起不来新的发言 —— 不管它落在起跑途中的哪一步。
//
// 一轮发言从占锁到 CLI 起来隔着几十次读写。这里不挑时刻:先空跑一遍数出有多少步,再让停止依次落在每一步上,
// 每次都要求「停完那一刻之后一个执行器都不起」。漏掉哪个窗口,对应那一步就红。
//   ① 开机接着谈收下的意见 × 分组暂停 / 上面那条「全部停下」:没起来就什么都没动过(状态、门、意见、讨论记录);
//   ② 人点的回炉、全新开场、分组继续这类没人点的接着谈 × 分组暂停 / 停止按钮 / 「全部停下」:停在两轮之间(没有进程可杀)也不再起下一轮,没谈的意见还欠着;
//   ③ 人在闸口上说一句(门开着 / 重启后门没了 / 讨论已经收口) × 分组暂停 / 「全部停下」:从请求进来那一刻数起,占门占锁之前、
//      意见正在落库、落完还没放门,停在哪一步都算「点了之后才停的」;反过来先停后点就是明确接着来,旧标记不作数;
//   ④ 执行器起不来:意见不算谈过,还欠着。
// 停下之后记的是停的那一下:暂停落「已暂停」,停止落「已取消」——混成一样的话,分组继续会把它当成已让位的跳过去。
//
// 跑法(自带临时库,执行器是假的):npm -w server run test:duet-gate-version(排在它后面)
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { releaseTmpDb } from "./tmp-db.js";

const root = mkdtempSync(join(tmpdir(), "navi-duet-start-boundary-"));
process.env.NAVI_DB = join(root, "navi.db");
process.env.NAVI_RUNS_DIR = join(root, "runs");

let failure: unknown = null;
try {
  const { db, dbClient, ensureSchema } = await import("../src/db/index.js");
  const { groups, projects, tasks } = await import("../src/db/schema.js");
  const { mountDuetGateRoutes } = await import("../src/duet/gate-route.js");
  const { openGateVersion } = await import("../src/duet/gates.js");
  const { resumeAtGate, runDuet } = await import("../src/duet/index.js");
  const { acceptGateNote, pendingGateNote } = await import("../src/duet/pending-note.js");
  const { holdDispatched } = await import("../src/dispatch-hold.js");
  const { ClaudeExecutor } = await import("../src/executors/claude.js");
  const { CodexExecutor } = await import("../src/executors/codex.js");
  const { isTurnClaimed } = await import("../src/runs.js");
  const { pauseGroup } = await import("../src/scheduler.js");
  const { resumeOrRunTask } = await import("../src/task-resume.js");
  const { mountTaskRunRoutes } = await import("../src/task-run-routes.js");
  const { Hono } = await import("hono");

  await ensureSchema();
  const at = new Date().toISOString();
  await db.insert(projects).values({ id: "p", name: "duet start", repoPath: root, apiKeys: null, createdAt: at });
  const api = new Hono();
  mountTaskRunRoutes(api);
  mountDuetGateRoutes(api);

  // ── 假执行器:起来记一笔,过一拍说完;被杀就当场收场 ─────────────────────────────
  let started = 0;
  let broken = false;
  const run = () => {
    if (broken) throw new Error("执行器起不来");
    started += 1;
    let end = () => {};
    const killed = new Promise<void>((resolve) => { end = resolve; });
    return {
      sessionId: `fake-${started}`, commandLine: "fake",
      events: (async function* () {
        await Promise.race([killed, new Promise((resolve) => setTimeout(resolve, 5))]);
        yield { kind: "text", text: "说完了" };
        yield { kind: "done", exitStatus: 0 };
      })(),
      kill: () => end(), cleanup: async () => ({ kind: "empty" }),
    };
  };
  for (const executor of [ClaudeExecutor, CodexExecutor]) executor.prototype.run = run as never;

  const transcript = (id: string) => join(root, "runs", id, "transcript.jsonl");
  const opening = `${JSON.stringify({ round: 1, speaker: "A", text: "甲" })}\n${JSON.stringify({ round: 1, speaker: "B", text: "乙" })}\n`;
  const said = (id: string) => readFileSync(transcript(id), "utf8").split("\n").filter((line) => line.includes('"speaker":"user"')).length;
  const seed = async (id: string, gateG1: "on" | "off" = "off") => {
    await db.insert(groups).values({ id: `g-${id}`, projectId: "p", name: id, mode: "parallel", paused: false, createdAt: at } as never);
    await db.insert(tasks).values([
      { id: `boss-${id}`, projectId: "p", title: "派活的", body: "", mode: "single", status: "done", agentType: "claude", createdAt: at, updatedAt: at },
      {
        id, projectId: "p", groupId: `g-${id}`, dispatchedBy: `boss-${id}`, title: id, body: "", mode: "duet", status: "awaiting_review",
        duet: JSON.stringify({ topic: "起跑边界", voiceA: "claude", voiceB: "codex", gateG1, maxRounds: 2 }),
        useWorktree: false, autoTitle: false, createdAt: at, updatedAt: at,
      },
    ] as never);
    mkdirSync(join(root, "runs", id), { recursive: true });
    writeFileSync(transcript(id), opening);
  };
  const row = async (id: string) => (await db.select().from(tasks).where(eq(tasks.id, id)))[0]!;

  type Stop = { name: string; press: (id: string) => Promise<unknown> };
  const groupPause: Stop = { name: "分组暂停", press: (id) => pauseGroup(`g-${id}`) };
  const holdAll: Stop = { name: "全部停下", press: (id) => holdDispatched(`boss-${id}`) };
  // 停止按钮只在它认「有东西在跑」时才答应;没答应的不算停过。
  const stopButton: Stop = { name: "停止", press: async (id) => (await api.request(`/tasks/${id}/stop`, { method: "POST" })).status === 200 };

  /** 占着锁期间(`whole` = 从一开始)的第 `step` 次读写之前、事务提交之后按停;0 = 不按,只数步数。返回停完那一刻已经起了几个。 */
  const attempt = async (id: string, start: () => Promise<unknown>, step: number, stop?: Stop, whole = false) => {
    const client = dbClient as { execute: typeof dbClient.execute; transaction: typeof dbClient.transaction };
    const execute = dbClient.execute.bind(dbClient);
    const transaction = dbClient.transaction.bind(dbClient);
    const before = started;
    let steps = 0;
    let stopping = false;
    let atStop: number | null = null;
    const tick = async () => {
      if (stopping || !(whole || isTurnClaimed(id)) || ++steps !== step || !stop) return;
      stopping = true;
      if (await stop.press(id) !== false) atStop = started - before;
      stopping = false;
    };
    client.execute = (async (statement: Parameters<typeof execute>[0]) => { await tick(); return execute(statement); }) as typeof execute;
    client.transaction = (async (mode: Parameters<typeof transaction>[0]) => {
      await tick();
      const opened = await transaction(mode);
      const commit = opened.commit.bind(opened);
      opened.commit = async () => { await commit(); await tick(); };
      return opened;
    }) as typeof transaction;
    const atRest = () => !isTurnClaimed(id) || openGateVersion(id) !== null;
    let returned: unknown;
    try {
      returned = await start();
      if (whole) for (let i = 0; i < 200 && !atRest(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    } finally { Object.assign(client, { execute, transaction }); }
    for (let i = 0; i < 200 && !atRest(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    return { steps, atStop, started: started - before, returned };
  };

  const note = { kind: "inject", text: "补风险" } as const;
  const paths = [
    { name: "开机接着谈", owes: true, automatic: true, stops: [groupPause, holdAll], start: (id: string) => resumeAtGate(id, note, { automatic: true }) },
    { name: "人点的回炉", owes: true, automatic: false, stops: [groupPause, stopButton], start: (id: string) => resumeAtGate(id, note) },
    { name: "全新开场", owes: false, automatic: false, stops: [groupPause, stopButton], start: (id: string) => runDuet(id) },
    { name: "没人点的接着谈", owes: false, automatic: false, stops: [groupPause, holdAll], start: (id: string) => resumeOrRunTask(id, { origin: "auto", reason: "group" }) },
  ];
  let serial = 0;
  for (const path of paths) {
    const prepare = async () => {
      const id = `t${serial++}`;
      await seed(id);
      if (path.owes) await acceptGateNote(id, note, null, [] as never);
      return id;
    };
    const dry = await prepare();
    const full = await attempt(dry, () => path.start(dry), 0);
    assert.ok(full.started >= 2 && full.steps > 10, `${path.name}:前提,不按停时真的跑起来了(${full.started} 次发言,${full.steps} 步)`);
    if (path.owes) assert.deepEqual([said(dry), await pendingGateNote(dry)], [1, null], `${path.name}:谈过就了结,恰好一遍`);

    for (const stop of path.stops) {
      let honored = 0;
      let beforeStart = 0;
      for (let step = 1; step <= full.steps; step++) {
        const id = await prepare();
        const untouched = await row(id);
        const result = await attempt(id, () => path.start(id), step, stop);
        if (result.atStop === null) continue;
        honored += 1;
        const where = `${path.name} × ${stop.name} @ 第 ${step} 步`;
        assert.equal(result.started, result.atStop, `${where}:停完之后又起了 ${result.started - result.atStop} 个执行器`);
        if (path.owes) assert.equal(!!await pendingGateNote(id), said(id) === 0, `${where}:没写进记录就还欠着,写了就了结`);
        const settled = (await row(id)).status;
        const wants = stop === stopButton ? "canceled" : "paused";
        if (settled !== wants && !(path.automatic && result.started === 0)) {
          assert.deepEqual([settled, result.started], ["done", full.started], `${where}:落成了 ${settled},该是 ${wants}(说完之后才按的除外)`);
        }
        if (stop === holdAll && settled === "paused") assert.equal((await row(id)).holdOwedBy, `boss-${id}`, `${where}:「接着跑」要认得出它欠一次起跑`);
        if (result.started > 0) continue;
        beforeStart += 1;
        if (path.owes) assert.equal(said(id), 0, `${where}:一个都没起来,意见不算谈过`);
        if (path.automatic) {
          const now = await row(id);
          assert.deepEqual([now.status, now.duetPendingNote, readFileSync(transcript(id), "utf8"), result.returned],
            [untouched.status, untouched.duetPendingNote, opening, false], `${where}:没起来就什么都没动过`);
        }
      }
      assert.ok(honored > 5 && beforeStart > 0, `${path.name} × ${stop.name}:前提,停真的落在了起跑途中(${honored} 步,起跑前 ${beforeStart} 步)`);
      console.log(`✓ ${path.name} × ${stop.name}:${honored} 个时刻逐个按停,停完之后一个都没再起(其中 ${beforeStart} 个在起跑之前)`);
    }
  }

  // ── ③ 人在闸口上说一句 ────────────────────────────────────────────────────
  const say = async (id: string) => (await api.request(`/tasks/${id}/gate`, { method: "POST", body: JSON.stringify(note) })).status;
  const gatePaths = [
    { name: "门开着", prepare: async (id: string) => {
      await seed(id, "on");
      void runDuet(id);
      for (let i = 0; i < 600 && openGateVersion(id) === null; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      assert.notEqual(openGateVersion(id), null, "前提:讨论停在门上");
    } },
    { name: "重启后门没了", prepare: (id: string) => seed(id) },
    { name: "讨论已经收口", prepare: async (id: string) => { await seed(id); await db.update(tasks).set({ status: "done" }).where(eq(tasks.id, id)); } },
  ];
  for (const path of gatePaths) {
    const prepare = async () => { const id = `g${serial++}`; await path.prepare(id); return id; };
    const dry = await prepare();
    const full = await attempt(dry, () => say(dry), 0, undefined, true);
    assert.ok(full.started >= 2 && full.steps > 10, `${path.name}:前提,不按停时真的谈起来了`);
    assert.deepEqual([said(dry), await pendingGateNote(dry)], [1, null], path.name);
    for (const stop of [groupPause, holdAll]) {
      let refused = 0;
      let withdrawn = 0;
      for (let step = 1; step <= full.steps; step++) {
        const id = await prepare();
        const before = await row(id);
        const result = await attempt(id, () => say(id), step, stop, true);
        if (result.atStop === null) continue;
        const where = `${path.name} × ${stop.name} @ 第 ${step} 步`;
        assert.equal(result.started, result.atStop, `${where}:停完之后又起了 ${result.started - result.atStop} 个执行器`);
        if (result.returned === 409) {
          refused += 1;
          assert.deepEqual([(await row(id)).status, await pendingGateNote(id), said(id), result.started], [before.status, null, 0, 0], `${where}:没收下就什么都没动过`);
          if (path.name === "门开着") assert.notEqual(openGateVersion(id), null, `${where}:门接着等`);
          continue;
        }
        if (result.started === 0) withdrawn += 1;
        const settled = (await row(id)).status;
        if (settled !== "paused") {
          assert.ok(result.started === full.started && ["done", "awaiting_review"].includes(settled), `${where}:落成了 ${settled},该是 paused(说完之后才按的除外)`);
        }
        assert.equal(!!await pendingGateNote(id), said(id) === 0, `${where}:收下了,没送到就还欠着`);
      }
      assert.ok(refused > 0 && withdrawn > 0, `${path.name} × ${stop.name}:前提,停落在了收下之前(${refused})和收下之后、起跑之前(${withdrawn})`);
      const id = await prepare();
      await stop.press(id);
      const after = await attempt(id, () => say(id), 0, undefined, true);
      assert.ok(after.started >= 2 && said(id) === 1, `${path.name} × ${stop.name}:先停后点是明确接着来,却没谈`);
      console.log(`✓ ${path.name} × ${stop.name}:点了之后逐个时刻按停都拦得住(${refused} 个没收下、${withdrawn} 个收下后撤回);先停后点照常谈`);
    }
  }

  // ── ④ 执行器起不来 ────────────────────────────────────────────────────────
  {
    await seed("broken");
    await acceptGateNote("broken", note, null, [] as never);
    broken = true;
    const failed = await attempt("broken", () => resumeAtGate("broken", note), 0);
    assert.deepEqual([failed.started, said("broken"), !!await pendingGateNote("broken"), (await row("broken")).status], [0, 0, true, "failed"]);
    broken = false;
    await attempt("broken", () => resumeAtGate("broken", note), 0);
    assert.deepEqual([said("broken"), await pendingGateNote("broken")], [1, null]);
    console.log("✓ 执行器起不来:意见还欠着,下一次照样谈到");
  }
} catch (error) {
  failure = error;
} finally {
  await releaseTmpDb();
  rmSync(root, { recursive: true, force: true });
}
if (failure) {
  console.error(failure);
  process.exit(1);
}
process.exit(0);
