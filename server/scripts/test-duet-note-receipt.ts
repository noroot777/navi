// 闸口上收下的那句意见,什么时候算「谈过了」(duet/launch.ts、duet/pending-note.ts):只认讨论者收下它的回执,
// 不认进程起来了。codex 的输入是进程起来之后才送的,送不进去的那一轮进程照样起过。
//
//   ① 明确拒收、说不上来:那句还欠着,没写进记录,失败的那一轮上写着它没丢;重试、重启、再说一句,三条路都接得上,恰好谈一遍;
//   ② 回执迟到:等不到就先按没收下,迟到的确认来了照样了结;答出来了也算收到;
//   ③ 写进了记录、欠账那一笔却没清掉:认得出谈过,不说第二遍,也不连累这一轮;
//   ④ 迟到的确认只清自己那一句,不碰后来又收下的;
//   ⑤ 收下了、讨论记录却写不进去:照样是谈过了 —— 这一轮不算失败,重试、重启、再说一句都不拿它再问一遍,那一行事后补上;
//   ⑥ 连库也写不进去、进程又没了:说不清收没收到,开机不自己重问,说给用户听,由他定。
//
// 跑法(自带临时库,执行器是假的):npm -w server run test:duet-gate-version(排在它后面)
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { InputAcceptance } from "../src/executors/types.js";
import { releaseTmpDb } from "./tmp-db.js";

const root = mkdtempSync(join(tmpdir(), "navi-duet-note-receipt-"));
process.env.NAVI_DB = join(root, "navi.db");
process.env.NAVI_RUNS_DIR = join(root, "runs");
process.env.NAVI_TURN_INPUT_ACK_MS = "40";

let failure: unknown = null;
try {
  const { db, dbClient, ensureSchema } = await import("../src/db/index.js");
  const { projects, tasks } = await import("../src/db/schema.js");
  const { mountDuetGateRoutes } = await import("../src/duet/gate-route.js");
  const { resumeDuet } = await import("../src/duet/index.js");
  const { NOT_DELIVERED_NOTE } = await import("../src/duet/launch.js");
  const { acceptGateNote, pendingGateNote, resumePendingNotes, settleGateNote } = await import("../src/duet/pending-note.js");
  const { recordUserTurn } = await import("../src/duet/heard-lines.js");
  const { readDuetTurns } = await import("../src/duet/transcript-reads.js");
  const { ClaudeExecutor } = await import("../src/executors/claude.js");
  const { CodexExecutor } = await import("../src/executors/codex.js");
  const { isTurnClaimed } = await import("../src/runs.js");
  const { Hono } = await import("hono");

  await ensureSchema();
  const at = new Date().toISOString();
  await db.insert(projects).values({ id: "p", name: "duet receipt", repoPath: root, apiKeys: null, createdAt: at });
  const api = new Hono();
  mountDuetGateRoutes(api);

  // ── 假执行器:`next` 说这一轮的回执是哪一档、答不答得出来;说完就恢复成正常的 ────────────────
  type Script = { receipt?: () => Promise<InputAcceptance>; answers: boolean; lastsMs?: number; onRun?: () => void };
  const fine: Script = { answers: true };
  let next: Script = fine;
  let heard: string[] = []; // 讨论者真的收到的输入
  let asked: string[] = []; // 起过的每一轮拿去的输入,答没答出来都算
  const run = (opts: { prompt: string }) => {
    const { receipt, answers, lastsMs = 1, onRun } = next;
    next = fine;
    asked.push(opts.prompt);
    onRun?.();
    if (answers) heard.push(opts.prompt);
    return {
      sessionId: "fake", commandLine: "fake", ...(receipt ? { inputAccepted: receipt() } : {}),
      events: (async function* () {
        await new Promise((resolve) => setTimeout(resolve, lastsMs));
        if (answers) yield { kind: "text", text: "说完了\n[可收敛]\n与对方一致：是\n结论：可行" };
        else yield { kind: "error", message: "连不上" };
        yield { kind: "done", exitStatus: answers ? 0 : 1 };
      })(),
      kill() {}, cleanup: async () => ({ kind: "empty" }),
    };
  };
  for (const executor of [ClaudeExecutor, CodexExecutor]) executor.prototype.run = run as never;

  const transcript = (id: string) => join(root, "runs", id, "transcript.jsonl");
  const rows = (id: string) => readFileSync(transcript(id), "utf8").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { type?: string; speaker?: string; round?: number; text?: string; notice?: string; phase?: string });
  const said = (id: string) => rows(id).filter((row) => row.speaker === "user").map((row) => row.text);
  const status = async (id: string) => (await db.select().from(tasks).where(eq(tasks.id, id)))[0]!.status;
  const rest = async (id: string) => {
    for (let i = 0; i < 600 && isTurnClaimed(id); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    await new Promise((resolve) => setTimeout(resolve, 15)); // failDuet 的落位是不等的
  };
  const seed = async (id: string) => {
    await db.insert(tasks).values({
      id, projectId: "p", title: id, body: "", mode: "duet", status: "awaiting_review",
      duet: JSON.stringify({ topic: "回执", voiceA: "codex", voiceB: "claude", gateG1: "off", maxRounds: 2 }),
      useWorktree: false, autoTitle: false, createdAt: at, updatedAt: at,
    } as never);
    mkdirSync(join(root, "runs", id), { recursive: true });
    writeFileSync(transcript(id), ["A", "B"].map((speaker) => JSON.stringify({ round: 1, speaker, text: "[可收敛]", raised: true, agrees: true })).join("\n") + "\n");
  };
  const say = async (id: string, text: string) => {
    const response = await api.request(`/tasks/${id}/gate`, { method: "POST", body: JSON.stringify({ kind: "inject", text }) });
    assert.ok(response.ok, `${id}:${await response.text()}`);
    await rest(id);
  };

  // ── ① 拒收、说不上来 ──────────────────────────────────────────────────────
  for (const receipt of ["refused", "unknown"] as const) {
    const recoveries: [string, string, (id: string) => Promise<unknown>][] = [
      ["重试", "补风险", (id) => resumeDuet(id)],
      ["重启", "补风险", async (id) => { await resumePendingNotes(); await rest(id); }],
      ["再说一句", "补风险\n\n再看成本", (id) => say(id, "再看成本")],
    ];
    for (const [how, expected, recover] of recoveries) {
      const id = `${receipt}-${how}`;
      await seed(id);
      next = { receipt: async () => receipt, answers: false };
      await say(id, "补风险");
      assert.deepEqual([await status(id), said(id), (await pendingGateNote(id))?.action.text], ["failed", [], "补风险"], `${id}:没送到就还欠着`);
      assert.ok(rows(id).some((row) => row.speaker === "A" && row.notice?.includes(NOT_DELIVERED_NOTE)), `${id}:失败那一轮上看得见它没丢`);
      heard = [];
      await recover(id);
      assert.deepEqual([await status(id), said(id), await pendingGateNote(id)], ["done", [expected], null], `${id}:接着谈,恰好一遍`);
      assert.ok(heard[0]?.includes(expected), `${id}:头一轮说的就是那句,不是先重跑别的`);
      const spoken = rows(id).findIndex((row) => row.speaker === "user");
      const round = rows(id)[spoken]!.round;
      const starts = rows(id).flatMap((row, index) => row.phase === "start" && row.speaker === "A" && row.round === round ? [index] : []);
      assert.ok(starts.at(-1)! > spoken, `${id}:人的话排在这一轮发言前面`);
    }
  }
  console.log("✓ 拒收、说不上来:那句还欠着、看得见;重试、重启、再说一句都接得上,恰好一遍");

  // ── ② 回执迟到 ────────────────────────────────────────────────────────────
  {
    await seed("late");
    next = { receipt: () => new Promise((resolve) => setTimeout(() => resolve("accepted"), 90)), answers: true, lastsMs: 150 };
    await say("late", "补风险");
    assert.deepEqual([await status("late"), said("late"), await pendingGateNote("late")], ["done", ["补风险"], null]);
    // 收下了、那一轮后来断了:话已经在讨论者那边,欠账了结,不再自己说第二遍。
    await seed("late-failed");
    next = { receipt: () => new Promise((resolve) => setTimeout(() => resolve("accepted"), 90)), answers: false, lastsMs: 150 };
    await say("late-failed", "补风险");
    assert.deepEqual([await status("late-failed"), said("late-failed"), await pendingGateNote("late-failed")], ["failed", ["补风险"], null]);
    assert.ok(!rows("late-failed").some((row) => row.notice?.includes(NOT_DELIVERED_NOTE)), "送到了就不说没送到");
    await seed("silent");
    next = { receipt: () => new Promise(() => {}), answers: true };
    await say("silent", "补风险");
    assert.deepEqual([await status("silent"), said("silent"), await pendingGateNote("silent")], ["done", ["补风险"], null], "答出来了就是收到了");
    assert.ok(!rows("silent").some((row) => row.notice?.includes(NOT_DELIVERED_NOTE)));
    console.log("✓ 回执迟到:来了照样了结;答出来了也算收到");
  }

  // ── ③ 清账那一笔没写成 ────────────────────────────────────────────────────
  {
    await seed("uncleared");
    await dbClient.execute("CREATE TRIGGER clear_fail BEFORE UPDATE OF duet_pending_note ON tasks WHEN NEW.duet_pending_note IS NULL BEGIN SELECT RAISE(ABORT, '清不掉'); END");
    await say("uncleared", "补风险");
    await dbClient.execute("DROP TRIGGER clear_fail");
    const left = (await db.select({ note: tasks.duetPendingNote }).from(tasks).where(eq(tasks.id, "uncleared")))[0]!.note;
    assert.deepEqual([await status("uncleared"), said("uncleared"), !!left, await pendingGateNote("uncleared")], ["done", ["补风险"], true, null]);
    await say("uncleared", "再看成本");
    assert.deepEqual(said("uncleared"), ["补风险", "再看成本"], "谈过的不跟新的并在一起再说一遍");
    console.log("✓ 清账没写成:认得出谈过,不说第二遍");
  }

  // ── ④ 只清自己那一句 ──────────────────────────────────────────────────────
  {
    await seed("newer");
    await acceptGateNote("newer", { kind: "inject", text: "第一句" }, null, [] as never);
    const first = (await pendingGateNote("newer"))!;
    await acceptGateNote("newer", { kind: "inject", text: "第二句" }, null, [] as never);
    await recordUserTurn("newer", { round: 2, text: "第一句", kind: "inject", noteId: first.id });
    assert.equal((await pendingGateNote("newer"))?.action.text, "第一句\n\n第二句");
    await settleGateNote("newer");
    assert.equal(await pendingGateNote("newer"), null);
    console.log("✓ 迟到的确认不碰后来收下的");
  }

  // ── ⑤ 收下了,讨论记录写不进去 ─────────────────────────────────────────────
  // 拿一个目录占住文件名:读和写都不成。
  const block = (id: string) => { renameSync(transcript(id), `${transcript(id)}.bak`); mkdirSync(transcript(id)); };
  const unblock = (id: string) => { rmSync(transcript(id), { recursive: true }); renameSync(`${transcript(id)}.bak`, transcript(id)); };
  const until = async (ready: () => boolean | Promise<boolean>, what: string) => {
    for (let i = 0; i < 1_000; i++) { if (await ready()) return; await new Promise((resolve) => setTimeout(resolve, 5)); }
    assert.fail(what);
  };
  const columns = async (id: string) => (await db.select({ note: tasks.duetPendingNote, lines: tasks.duetHeardLines }).from(tasks).where(eq(tasks.id, id)))[0]!;
  const times = (text: string) => asked.filter((prompt) => prompt.startsWith("=== 用户") && prompt.includes(text)).length;
  const post = async (id: string, action: Record<string, unknown>) => {
    const response = await api.request(`/tasks/${id}/gate`, { method: "POST", body: JSON.stringify(action) });
    assert.ok(response.ok, `${id}:${await response.text()}`);
    await rest(id);
  };
  const late = () => new Promise<InputAcceptance>((resolve) => setTimeout(() => resolve("accepted"), 90));
  const said1 = { kind: "ask", text: "补风险" };
  for (const [entry, action, script, voices] of [
    ["注入", { kind: "inject", text: "补风险" }, {}, 2],
    ["问 A", { ...said1, target: "A" }, {}, 1],
    ["问 B", { ...said1, target: "B" }, {}, 1],
    ["问双方", said1, {}, 2],
    ["迟到的确认", { ...said1, target: "A" }, { receipt: late, lastsMs: 150 }, 1],
  ] as const) {
    for (const how of ["重启", "再说一句"] as const) {
      const id = `unwritten-${entry}-${how}`;
      await seed(id);
      asked = [];
      next = { answers: true, ...script, onRun: () => block(id) };
      await post(id, action);
      assert.deepEqual([await status(id), times("补风险"), (await columns(id)).note], ["done", voices, null], `${id}:收下了就是谈过了,这一轮照样谈完`);
      unblock(id);
      if (how === "重启") { await resumePendingNotes(); await rest(id); } else await say(id, "再看成本");
      assert.equal(times("补风险"), voices, `${id}:又拿同一句话去问了一遍`);
      await until(async () => said(id).includes("补风险") && (await columns(id)).lines === null, `${id}:那一行没有补上`);
      assert.deepEqual(said(id).sort(), how === "重启" ? ["补风险"] : ["补风险", "再看成本"].sort(), id);
    }
  }
  {
    // 收下了、那一轮自己断了:开机不重问;人点重试是重跑那一轮,人的原话照样在里面,哪怕那一行还没补上。
    const id = "unwritten-retry";
    await seed(id);
    asked = [];
    next = { answers: false, lastsMs: 60, onRun: () => { block(id); setTimeout(() => unblock(id), 30); } };
    await say(id, "补风险");
    assert.deepEqual([await status(id), said(id), (await columns(id)).note, !!(await columns(id)).lines], ["failed", [], null, true]);
    assert.ok(!rows(id).some((row) => row.notice?.includes(NOT_DELIVERED_NOTE)), "收下了就不说没送到");
    const automatic = times("补风险");
    await resumeDuet(id);
    assert.deepEqual([automatic, times("补风险"), await status(id), said(id)], [1, 3, "done", ["补风险"]], "重试 = A 重跑、B 补跑");
  }
  {
    // CLI 起来之后、状态没写成:话已经交出去了,开机不再问。
    const id = "begun-fails";
    await seed(id);
    await acceptGateNote(id, { kind: "inject", text: "补风险" }, null, [] as never);
    asked = [];
    await dbClient.execute(`CREATE TRIGGER begun_fail BEFORE UPDATE OF status ON tasks WHEN NEW.id = '${id}' AND NEW.status = 'running' BEGIN SELECT RAISE(ABORT, '写不进去'); END`);
    await resumePendingNotes();
    await rest(id);
    await dbClient.execute("DROP TRIGGER begun_fail");
    assert.deepEqual([times("补风险"), said(id), (await columns(id)).note], [1, ["补风险"], null]);
    await resumePendingNotes();
    await rest(id);
    assert.equal(times("补风险"), 1);
  }
  console.log("✓ 收下了、讨论记录写不进去:注入、问一边、问双方、迟到的确认都不再问第二遍,那一行事后补上");

  // ── ⑥ 两边都写不进去 ──────────────────────────────────────────────────────
  {
    const id = "both";
    await seed(id);
    asked = [];
    await dbClient.execute(`CREATE TRIGGER lines_fail BEFORE UPDATE OF duet_heard_lines ON tasks BEGIN SELECT RAISE(ABORT, '写不进去'); END`);
    next = { answers: true, onRun: () => block(id) };
    await say(id, "补风险");
    unblock(id);
    const left = (await columns(id)).note!;
    assert.deepEqual([await status(id), times("补风险"), await pendingGateNote(id)], ["done", 2, null], "这个进程还记得它收下了");
    assert.equal((JSON.parse(left) as { asked?: string }).asked, "now", "库里那一份说的是「问了,不知道结果」,不是「没问过」");
    await dbClient.execute("DROP TRIGGER lines_fail");
    await until(async () => said(id).length === 1 && (await columns(id)).note === null, "写得进去之后没有补上");

    // 进程死在这当中,库里剩下的就是上面那一份。
    for (const how of ["重试", "再说一句"] as const) {
      const dead = `both-dead-${how}`;
      await seed(dead);
      await db.update(tasks).set({ duetPendingNote: left.replace(/"id":"[^"]+"/, `"id":"${dead}"`), status: "failed" }).where(eq(tasks.id, dead));
      asked = [];
      await resumePendingNotes();
      await rest(dead);
      await resumePendingNotes();
      await rest(dead);
      const notes = (await readDuetTurns(dead) as { error?: string }[]).filter((row) => row.error?.includes("说不清讨论者收没收到"));
      assert.deepEqual([times("补风险"), notes.length, (await pendingGateNote(dead))?.action.text], [0, 1, "补风险"], `${dead}:开机不自己再问,只说一遍`);
      if (how === "重试") await resumeDuet(dead); else await say(dead, "再看成本");
      const expected = how === "重试" ? "补风险" : "补风险\n\n再看成本";
      assert.deepEqual([times(expected), said(dead), await pendingGateNote(dead), await status(dead)], [2, [expected], null, "done"], dead);
    }
    console.log("✓ 两边都写不进去、进程又没了:开机不自己重问,用户看得见,由他定");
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
