// 没人点、系统自己接着谈的那句意见（duet/pending-note.ts startOwed），跟别的自动起跑守同一套次序。
//
//   ① 串行分组继续：队列里前面有没做完的，后面几场欠着的意见都等着；前面的一做完就轮到下一场，一次只有一场在谈；
//   ② 开机、接着跑、调度 tick 这几个入口同样；轮不到的那句留着，轮到了由 tick 接上，收了口的也一样；
//   ③ 同组名额满了不起，腾出来再起；
//   ④ 占着队列执行位、还没起来时按了暂停：回到「等你裁决」，不是待办；放开后接着谈；
//   ⑤ 人点了运行、占着执行位还没起来时按了暂停：回到待办，当没起过；放开后照常起。
//   ⑥ 收了口的（完成、失败）开机补谈，占到了锁、还没开工就被按住：放开后照样接着谈，不管从哪儿放开；真的谈过、没谈成的不自己再来。
//   ⑦ 开机那一趟没办成（正被占着、记录读不了、查库出错），以及起跑途中任何一次读写库出错：好了之后由 tick 接上，要么记失败，不会没人管。
//   ⑧ 几趟巡检叠在一起：查出来之后停在哪一步，别的那趟谈过、记了失败的都不再起；这个进程里交代过的，晚到的开机那一趟也不碰。
//   ⑨ 已经有一轮问过、没确认收下的（等用户定）：哪个入口都不再自己问；上一个进程死在问的当中的，说一声、停着，也只说一声。
//
// 跑法（自带临时库，执行器是假的）：npm -w server run test:duet-gate-version（排在它后面）
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { releaseTmpDb } from "./tmp-db.js";

const root = mkdtempSync(join(tmpdir(), "navi-duet-held-notes-"));
process.env.NAVI_DB = join(root, "navi.db");
process.env.NAVI_RUNS_DIR = join(root, "runs");

let failure: unknown = null;
try {
  const { db, dbClient, ensureSchema } = await import("../src/db/index.js");
  const { groups, projects, queueItems, tasks } = await import("../src/db/schema.js");
  const { holdDispatched, releaseDispatched } = await import("../src/dispatch-hold.js");
  const { acceptGateNote, forgetHandledNotes, pendingGateNote, sweepPendingNotes } = await import("../src/duet/pending-note.js");
  const resumePendingNotes = () => { forgetHandledNotes(); return sweepPendingNotes(); }; // 重启之后的那一趟
  const { ClaudeExecutor } = await import("../src/executors/claude.js");
  const { CodexExecutor } = await import("../src/executors/codex.js");
  const { mountGroupRoutes } = await import("../src/group-routes.js");
  const { startLaunchRequests } = await import("../src/launch-request.js");
  const { claimOwnTurn, claimWorkspaceTurn, isTurnClaimed, releaseTurn } = await import("../src/runs.js");
  const { tick } = await import("../src/schedules.js");
  const { mountTaskRunRoutes } = await import("../src/task-run-routes.js");
  const { Hono } = await import("hono");

  await ensureSchema();
  await startLaunchRequests();
  const at = new Date().toISOString();
  await db.insert(projects).values({ id: "p", name: "duet held notes", repoPath: root, apiKeys: null, createdAt: at });
  const api = new Hono();
  mountTaskRunRoutes(api);
  mountGroupRoutes(api);

  // ── 假执行器：`preparing` 不空时，起跑停在准备这一步等它 ───────────────────────
  let preparing: Promise<void> | null = null;
  let started = 0;
  let broken = false;
  for (const executor of [ClaudeExecutor, CodexExecutor]) {
    executor.prototype.prepareResume = (async () => { await preparing; }) as never;
    executor.prototype.run = (() => {
      const sessionId = `fake-${++started}`;
      return {
        sessionId, commandLine: "fake",
        events: (async function* () {
          await new Promise((resolve) => setTimeout(resolve, 4));
          yield { kind: "text", text: "说完了\n[可收敛]\n与对方一致：是\n结论：可行" };
          yield { kind: "done", exitStatus: broken ? 1 : 0 };
        })(),
        kill() {}, cleanup: async () => ({ kind: "empty" }),
      };
    }) as never;
  }

  type Member = { id: string; status: string; owes?: boolean; body?: object };
  const transcript = (id: string) => join(root, "runs", id, "transcript.jsonl");
  const opening = ["A", "B"].map((speaker) => `${JSON.stringify({ round: 1, speaker, text: "方案", raised: true, agrees: true, exit: 0 })}\n`).join("");
  const seed = async (group: string, mode: "serial" | "parallel", members: Member[]) => {
    await db.insert(groups).values({ id: group, projectId: "p", name: group, mode, paused: false, createdAt: at } as never);
    const common = { projectId: "p", body: "", useWorktree: false, autoTitle: false, createdAt: at, updatedAt: at };
    await db.insert(tasks).values({ ...common, id: `boss-${group}`, title: "派活的", mode: "single", status: "done", agentType: "claude" } as never);
    for (const [position, member] of members.entries()) {
      await db.insert(tasks).values({
        ...common, id: member.id, groupId: group, dispatchedBy: `boss-${group}`, title: member.id, mode: "duet", status: member.status,
        duet: JSON.stringify({ topic: member.id, voiceA: "claude", voiceB: "codex", gateG1: "off", maxRounds: 2 }),
        duetPendingNote: member.owes ? JSON.stringify({ id: `note-${member.id}`, action: { kind: "inject", text: "补风险" }, actingUserId: null }) : null,
        ...member.body,
      } as never);
      if (mode === "serial") await db.insert(queueItems).values({ queueId: `q-${group}`, taskId: member.id, position, createdAt: at } as never);
      mkdirSync(join(root, "runs", member.id), { recursive: true });
      writeFileSync(transcript(member.id), member.owes ? opening : "");
    }
  };
  const row = async (id: string) => (await db.select().from(tasks).where(eq(tasks.id, id)))[0]!;
  const until = async (ready: () => boolean | Promise<boolean>, what: string) => {
    for (let i = 0; i < 800; i++) { if (await ready()) return; await new Promise((resolve) => setTimeout(resolve, 5)); }
    assert.fail(`等不到：${what}`);
  };
  const done = (id: string) => until(async () => !isTurnClaimed(id) && (await row(id)).status === "done", `${id} 走完`);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
  const post = async (path: string) => {
    const response = await api.request(path, { method: "POST" });
    assert.ok(response.ok, `${path} → ${response.status} ${await response.clone().text()}`);
  };
  /** 这场讨论这一次谈了多久：第一句开口到最后一句说完。 */
  const span = (id: string) => {
    const said = readFileSync(transcript(id), "utf8").split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as { startedAt?: string; at?: string; text?: string }).filter((one) => one.startedAt && one.at && one.text);
    return [said[0]!.startedAt!, said.at(-1)!.at!] as const;
  };
  const inTurn = (ids: string[], where: string) => {
    for (let i = 1; i < ids.length; i++) assert.ok(span(ids[i - 1]!)[1] <= span(ids[i]!)[0], `${where}：${ids[i - 1]} 谈完才轮到 ${ids[i]}`);
  };
  const waits = async (id: string, status: string, where: string) =>
    assert.deepEqual([(await row(id)).status, !!await pendingGateNote(id), isTurnClaimed(id)], [status, true, false], `${where}：${id} 还没轮到，那句留着`);

  // ── ① 串行分组继续 ────────────────────────────────────────────────────────
  {
    const line = [{ id: "s1", status: "backlog" }, { id: "s2", status: "awaiting_review", owes: true }, { id: "s3", status: "awaiting_review", owes: true }, { id: "s4", status: "backlog" }];
    await seed("s", "serial", line);
    await post("/groups/s/pause");
    await post("/groups/s/run");
    for (const { id } of line) await done(id);
    inTurn(line.map(({ id }) => id), "串行分组继续");
    assert.deepEqual([await pendingGateNote("s2"), await pendingGateNote("s3")], [null, null]);
    // 队首就欠着：后面的也不许抢。
    const head = [{ id: "h1", status: "awaiting_review", owes: true }, { id: "h2", status: "awaiting_review", owes: true }, { id: "h3", status: "backlog" }];
    await seed("h", "serial", head);
    await post("/groups/h/pause");
    await post("/groups/h/run");
    for (const { id } of head) await done(id);
    inTurn(head.map(({ id }) => id), "队首欠着");
    console.log("✓ 串行分组继续：欠着的意见按队列先后，一场谈完才轮到下一场");
  }

  // ── ② 别的入口 ────────────────────────────────────────────────────────────
  {
    const entries: [string, (group: string) => Promise<unknown>][] = [
      ["开机", () => resumePendingNotes()],
      ["接着跑", async (group) => { await holdDispatched(`boss-${group}`); await releaseDispatched(`boss-${group}`); }],
      ["tick", () => tick()],
    ];
    for (const [at, [how, enter]] of entries.entries()) {
      const group = `e${at}`;
      const [first, second, closed] = [`${group}a`, `${group}b`, `${group}c`];
      // 前面那条在等人答复：不会自己动，后面两场都轮不到。
      await seed(group, "serial", [
        { id: first, status: "paused", body: { question: "选哪个" } },
        { id: second, status: "awaiting_review", owes: true }, { id: closed, status: "done", owes: how === "开机" },
      ]);
      if (how !== "开机") await acceptGateNote(closed, { kind: "inject", text: "补风险" }, null, [] as never); // 这个进程里收下的
      await enter(group);
      await settle();
      await waits(second, "awaiting_review", how);
      await waits(closed, "done", how);
      await db.update(tasks).set({ status: "done", question: null }).where(eq(tasks.id, first));
      await tick();
      await done(second);
      assert.equal(await pendingGateNote(second), null, `${how}：轮到了就谈`);
      await tick();
      await settle();
      await until(() => !isTurnClaimed(closed), closed);
      if (how === "开机") {
        assert.equal(await pendingGateNote(closed), null, "收了口的：开机时没轮到，轮到了照样接着谈");
        inTurn([second, closed], how);
      } else await waits(closed, "done", `${how}（收了口的只有开机才自己接着谈）`);
      await db.update(tasks).set({ duetPendingNote: null }).where(eq(tasks.id, closed));
    }
    console.log("✓ 开机、接着跑、tick：没轮到的都留着，前面的做完由 tick 接上");
  }

  // ── ③ 名额 ────────────────────────────────────────────────────────────────
  {
    const busy = ["n1", "n2", "n3", "n4"];
    await seed("n", "parallel", [...busy.map((id) => ({ id, status: "paused" })), { id: "n5", status: "awaiting_review", owes: true }]);
    const turns = busy.map((id) => [id, claimOwnTurn(id, "single")!] as const);
    await tick();
    await settle();
    await waits("n5", "awaiting_review", "同组满了");
    for (const [id, turn] of turns) releaseTurn(id, turn);
    await tick();
    await done("n5");
    console.log("✓ 同组名额满了不起，腾出来由 tick 接上");
  }

  // ── ④⑤ 占着执行位时按暂停 ──────────────────────────────────────────────────
  for (const [how, member, enter] of [
    ["补谈", { id: "k1", status: "awaiting_review", owes: true }, () => tick()],
    ["人点运行", { id: "k2", status: "backlog" }, () => post("/tasks/k2/run")],
  ] as const) {
    const { id } = member;
    await seed(`g-${id}`, "serial", [member]);
    let go = () => {};
    preparing = new Promise<void>((resolve) => { go = resolve; });
    const before = started;
    const entering = enter();
    await until(async () => isTurnClaimed(id) && ["queued", "running"].includes((await row(id)).status), `${how}：占到执行位`);
    await settle();
    await post(`/groups/g-${id}/pause`);
    go();
    preparing = null;
    await entering;
    await until(() => !isTurnClaimed(id), `${how}：撤回`);
    await settle();
    const now = await row(id);
    assert.deepEqual([now.status, now.startedAt, now.duetRun, started - before], [member.status, null, null, 0], `${how}：回到原来的等待状态，当没起过`);
    await post(`/groups/g-${id}/run`);
    await done(id);
    assert.equal(await pendingGateNote(id), null);
    console.log(`✓ ${how}占着执行位时按了暂停：回到原来的等待状态，放开后照常起`);
  }

  // ── ⑥ 收了口的，开工前被按住 ──────────────────────────────────────────────
  {
    const holds = [
      ["分组继续", (group: string) => post(`/groups/${group}/pause`), (group: string) => post(`/groups/${group}/run`)],
      ["接着跑", (group: string) => holdDispatched(`boss-${group}`), (group: string) => releaseDispatched(`boss-${group}`)],
      ["tick", (group: string) => post(`/groups/${group}/pause`), async (group: string) => {
        await db.update(groups).set({ paused: false }).where(eq(groups.id, group));
        await tick();
      }],
    ] as const;
    let n = 0;
    for (const [how, hold, release] of holds) for (const status of ["done", "failed"]) for (const mode of ["parallel", "serial"] as const) for (const early of [false, true]) {
      const group = `w${n++}`;
      const id = `${group}a`;
      const where = `${how} × ${status} × ${mode} × ${early ? "开机时就按着" : "占到锁之后才按"}`;
      await seed(group, mode, [{ id, status, owes: true }]);
      const before = started;
      if (early) {
        await hold(group);
        await resumePendingNotes();
      } else {
        let go = () => {};
        preparing = new Promise<void>((resolve) => { go = resolve; });
        await resumePendingNotes();
        await until(() => isTurnClaimed(id), `${where}：占到锁`);
        await settle();
        await hold(group);
        go();
        preparing = null;
        await until(() => !isTurnClaimed(id), `${where}：撤回`);
        await settle();
      }
      await waits(id, status, where);
      assert.equal(started, before, `${where}：没开工`);
      await release(group);
      await until(async () => await pendingGateNote(id) === null, `${where}：放开后接着谈`);
      await done(id);
    }
    // 真的起来过、没谈成：等人重试，巡检不反复再起。
    await seed("x", "parallel", [{ id: "xa", status: "done", owes: true }]);
    broken = true;
    await resumePendingNotes();
    await until(async () => !isTurnClaimed("xa") && (await row("xa")).status === "failed", "补谈没成");
    await db.update(tasks).set({ duetPendingNote: JSON.stringify({ id: "again", action: { kind: "inject", text: "补风险" }, actingUserId: null }) }).where(eq(tasks.id, "xa"));
    const before = started;
    await tick();
    await settle();
    assert.equal(started, before, "没谈成的不自己再来");
    console.log("✓ 收了口的开工前被按住：三种放开都接着谈；谈过没成的等人重试");
    broken = false;
    await db.update(tasks).set({ duetPendingNote: null }).where(eq(tasks.id, "xa"));
  }

  // ── ⑦ 开机那一趟没办成 ────────────────────────────────────────────────────
  {
    const execute = dbClient.execute.bind(dbClient) as (statement: unknown) => Promise<unknown>;
    const intercept = (before: (sql: string) => void) => {
      (dbClient as unknown as { execute: typeof execute }).execute = async (statement) => {
        before(typeof statement === "string" ? statement : (statement as { sql: string }).sql);
        return execute(statement);
      };
      return () => { (dbClient as unknown as { execute: typeof execute }).execute = execute; };
    };
    const trouble: [string, (id: string) => () => void][] = [
      ["工作区正被占着", (id) => claimWorkspaceTurn([id])!],
      ["记录读不了", (id) => {
        renameSync(transcript(id), `${transcript(id)}.bak`);
        mkdirSync(transcript(id));
        return () => { rmSync(transcript(id), { recursive: true }); renameSync(`${transcript(id)}.bak`, transcript(id)); };
      }],
      ["查库出错", () => intercept((sql) => { if (/from "tasks".*"duet_pending_note" is not null/i.test(sql)) throw new Error("读不出来"); })],
    ];
    let n = 0;
    for (const [what, begin] of trouble) for (const status of ["done", "failed"]) for (const mode of ["parallel", "serial"] as const) {
      const id = `b${n++}`;
      const where = `${what} × ${status} × ${mode}`;
      await seed(`g-${id}`, mode, [{ id, status, owes: true }]);
      const before = started;
      const over = begin(id);
      await resumePendingNotes().catch(() => {});
      await tick();
      await settle();
      over();
      assert.deepEqual([started, (await row(id)).status, !!await pendingGateNote(id)], [before, status, true], `${where}：先留着`);
      await tick();
      await until(async () => await pendingGateNote(id) === null, `${where}：好了就接着谈`);
      await done(id);
    }

    // 从开机查库到 CLI 起来，每一次读写库轮流坏一回：只许两种下场，接着谈成了，或者明明白白记成失败（那句还在）。
    const ends = new Map<string, number>();
    for (const mode of ["parallel", "serial"] as const) for (let at = 1; ; at++) {
      const id = `${mode}-${at}`;
      await seed(`g-${id}`, mode, [{ id, status: "done", owes: true }]);
      const before = started;
      let seen = 0;
      const over = intercept(() => { if (started === before && ++seen === at) throw new Error(`第 ${at} 次读写库坏了`); });
      await resumePendingNotes().catch(() => {});
      await settle();
      await until(() => !isTurnClaimed(id), `${id}：第一趟走完`);
      over();
      await tick();
      let end = "";
      await until(async () => {
        const [now, owes] = [(await row(id)).status, !!await pendingGateNote(id)];
        end = isTurnClaimed(id) ? "" : now === "done" && !owes ? "谈成了" : now === "failed" && owes ? "记了失败" : "";
        return !!end;
      }, `${id}：那句没人管了`);
      ends.set(end, (ends.get(end) ?? 0) + 1);
      await db.update(tasks).set({ duetPendingNote: null }).where(eq(tasks.id, id));
      if (seen < at) { assert.ok(at > 10, "前提：真的一步步坏过"); break; }
    }
    console.log(`✓ 开机那一趟没办成的，好了由 tick 接上；起跑途中逐次弄坏：${[...ends].map(([end, count]) => `${end} ${count} 次`).join("、")}`);
  }

  // ── ⑧ 几趟巡检叠在一起 ────────────────────────────────────────────────────
  {
    const execute = dbClient.execute.bind(dbClient) as (statement: unknown) => Promise<unknown>;
    const patch = (run: typeof execute) => { (dbClient as unknown as { execute: typeof execute }).execute = run; };
    broken = true; // 起来就没谈成：那句还欠着，等人重试
    let steps = 0;
    for (const mode of ["parallel", "serial"] as const) for (let at = 1; ; at++) {
      const id = `o-${mode}-${at}`;
      await seed(`g-${id}`, mode, [{ id, status: "done", owes: true }]);
      const before = started;
      let [seen, release, held] = [0, () => {}, false];
      const gate = new Promise<void>((resolve) => { release = resolve; });
      // 早的那一趟停在它的第 at 次读写库上（还没占到回合的那一段），晚的那一趟从头跑到尾。
      patch(async (statement) => {
        if (!held && !isTurnClaimed(id) && ++seen === at) { held = true; await gate; }
        return execute(statement);
      });
      const older = sweepPendingNotes([id]);
      await Promise.race([older, until(() => held, `${id}：停住`)]);
      if (!held) { // 占到回合之前的每一步都停过了
        patch(execute);
        await until(async () => !isTurnClaimed(id) && (await row(id)).status === "failed", id);
        assert.ok(at > 3, "前提：真的一步步停过");
        break;
      }
      await sweepPendingNotes([id]);
      await until(async () => started > before && !isTurnClaimed(id) && (await row(id)).status === "failed", `${id}：晚的那一趟谈过、没成`);
      const ran = started;
      await db.update(tasks).set({ duetPendingNote: JSON.stringify({ id: `left-${id}`, action: { kind: "inject", text: "补风险" }, actingUserId: null }) }).where(eq(tasks.id, id));
      release();
      await older;
      patch(execute);
      await settle();
      await waits(id, "failed", `${id}：早的那一趟放开之后`);
      assert.equal(started, ran, `${id}：早的那一趟不再起一次`);
      steps++;
    }
    // 开机那一趟来得晚，人已经在这个进程里说过、没谈成。
    await seed("late", "parallel", [{ id: "late-boot", status: "failed" }]);
    await acceptGateNote("late-boot", { kind: "inject", text: "补风险" }, null, [] as never);
    const before = started;
    await sweepPendingNotes();
    await settle();
    await waits("late-boot", "failed", "晚到的开机那一趟");
    assert.equal(started, before);
    broken = false;
    console.log(`✓ 几趟巡检叠在一起：在占到回合之前的 ${steps} 处各停过一次，谈过没成的都不再自己起`);
  }

  // ── ⑨ 问过、没确认收下的 ──────────────────────────────────────────────────
  {
    let n = 0;
    for (const asked of ["ended", "now"] as const) for (const status of ["awaiting_review", "failed", "done"]) for (const mode of ["parallel", "serial"] as const) {
      const id = `q${n++}`;
      const where = `${asked} × ${status} × ${mode}`;
      const note = { id: `note-${id}`, action: { kind: "inject", text: "补风险" }, actingUserId: null, asked, askedBy: "上一个进程" };
      await seed(`g-${id}`, mode, [{ id, status, owes: true, body: { duetPendingNote: JSON.stringify(note) } }]);
      await resumePendingNotes();
      await tick();
      await holdDispatched(`boss-g-${id}`);
      await releaseDispatched(`boss-g-${id}`);
      await post(`/groups/g-${id}/pause`);
      await post(`/groups/g-${id}/run`);
      await resumePendingNotes();
      await settle();
      await waits(id, status, where);
      const added = readFileSync(transcript(id), "utf8").split("\n").filter(Boolean).slice(2);
      assert.deepEqual([(await pendingGateNote(id))!.asked, added.length], ["ended", asked === "now" ? 1 : 0], where);
      if (asked === "now") assert.match(added[0]!, /说不清讨论者收没收到/, where);
    }
    console.log("✓ 问过、没确认收下的等用户定：开机、tick、接着跑、分组继续都不再自己问");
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
