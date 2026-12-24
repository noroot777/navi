// 闸口上收下的那句意见,什么时候算「谈过了」(duet/launch.ts、duet/pending-note.ts):只认讨论者收下它的回执,
// 不认进程起来了。codex 的输入是进程起来之后才送的,送不进去的那一轮进程照样起过。
//
//   ① 明确拒收、说不上来:那句还欠着,没写进记录,失败的那一轮上写着它没丢;重试、再说一句都接得上,恰好谈一遍。
//      一轮收了就停在等用户定:重启、调度都不会再把它叫起来;
//   ② 回执迟到:等不到就先按没收下,迟到的确认来了照样了结;答出来了也算收到;
//   ③ 写进了记录、欠账那一笔却没清掉:认得出谈过,不说第二遍,也不连累这一轮;
//   ④ 迟到的确认、开机那一趟都只动自己那一句,不碰后来又收下的,也不把这个进程正在问的当成上一个进程断在当中;
//   ⑤ 收下了、讨论记录却写不进去:照样是谈过了 —— 这一轮不算失败,重试、重启、再说一句都不拿它再问一遍,那一行事后补上;
//      只写进半截的一行不算写成,也不连累接在它后面的;
//   ⑥ 连库也写不进去、进程又没了:说不清收没收到,开机不自己重问,说给用户听,由他定;
//   ⑦ 明确拒收的在这一轮里接着送:连上了恰好一遍;越隔越久,到头了按失败收;等着的时候一直是在跑,停止、暂停当场拦得住,
//      停下之后谁也不会再把它叫起来;起跑失败、被拒收都不把以前说不清的那一次变成没问过;
//   ⑧ 收下的话还在补进记录时刷新页面:看得见,补上了也只有一条;
//   ⑨ 重启打断的那一句:恢复途中哪一步一时不成,下一趟巡检接着来,直到有回合接手、用户停下它,或者轮到用户定。
//
// 跑法(自带临时库,执行器是假的):npm -w server run test:duet-gate-version(排在它后面)
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { InputAcceptance } from "../src/executors/types.js";
import { releaseTmpDb } from "./tmp-db.js";

const root = mkdtempSync(join(tmpdir(), "navi-duet-note-receipt-"));
process.env.NAVI_DB = join(root, "navi.db");
process.env.NAVI_RUNS_DIR = join(root, "runs");
process.env.NAVI_TURN_INPUT_ACK_MS = "40";

const alive = setInterval(() => {}, 1_000); // 等回执的计时都不占着进程,这里又没有起服务
let failure: unknown = null;
try {
  const { db, dbClient, ensureSchema } = await import("../src/db/index.js");
  const { projects, tasks } = await import("../src/db/schema.js");
  const { mountDuetGateRoutes } = await import("../src/duet/gate-route.js");
  const { resumeAtGate, resumeDuet } = await import("../src/duet/index.js");
  const { undeliveredNote } = await import("../src/duet/launch.js");
  const { acceptGateNote, forgetHandledNotes, pendingGateNote, settleGateNote, sweepPendingNotes } = await import("../src/duet/pending-note.js");
  const resumePendingNotes = () => { forgetHandledNotes(); return sweepPendingNotes(); }; // 重启之后的那一趟
  const { recordUserTurn, unrecordedLines, withUnrecorded } = await import("../src/duet/heard-lines.js");
  const { readRows } = await import("../src/duet/transcript-file.js");
  const { readDuetTurns } = await import("../src/duet/transcript-reads.js");
  const { tick } = await import("../src/schedules.js");
  const { ClaudeExecutor } = await import("../src/executors/claude.js");
  const { CodexExecutor } = await import("../src/executors/codex.js");
  const { isRunning, isTurnClaimed } = await import("../src/runs.js");
  const { api: full } = await import("../src/routes.js");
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
  const { bus } = await import("../src/bus.js");
  let down = false; // 连不上:每一轮都明确拒收
  const run = (opts: { prompt: string }) => {
    const { receipt, answers, lastsMs = 1, onRun }: Script = down ? { receipt: async () => "refused", answers: false } : next;
    next = fine;
    asked.push(opts.prompt);
    onRun?.();
    if (answers) heard.push(opts.prompt);
    return {
      sessionId: "fake", commandLine: "fake", ...(receipt ? { inputAccepted: receipt() } : {}),
      events: (async function* () {
        await new Promise((resolve) => setTimeout(resolve, lastsMs));
        if (answers) yield { kind: "text", text: "说完了\n[可收敛]\n与对方一致：是\n结论：可行" };
        else yield { kind: "error", message: "登录失效了" };
        yield { kind: "done", exitStatus: answers ? 0 : 1 };
      })(),
      kill() {}, cleanup: async () => ({ kind: "empty" }),
    };
  };
  for (const executor of [ClaudeExecutor, CodexExecutor]) executor.prototype.run = run as never;

  // 等着再送的那几拍按真实时长走要半小时:把时钟往前拨,一拍等的多久从提示里读。
  const clock = Date.now;
  let ahead = 0;
  Date.now = () => clock() + ahead;

  const transcript = (id: string) => join(root, "runs", id, "transcript.jsonl");
  const rows = (id: string) => readFileSync(transcript(id), "utf8").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { type?: string; speaker?: string; round?: number; text?: string; notice?: string; phase?: string });
  const said = (id: string) => rows(id).filter((row) => row.speaker === "user").map((row) => row.text);
  const status = async (id: string) => (await db.select().from(tasks).where(eq(tasks.id, id)))[0]!.status;
  const rest = async (id: string) => {
    // 连着几下都没占着才算歇下:自己接着谈的那一趟,占锁排在几步查库之后。
    for (let i = 0, quiet = 0; i < 3_000 && quiet < 4; i++) { quiet = isTurnClaimed(id) ? 0 : quiet + 1; await new Promise((resolve) => setTimeout(resolve, 5)); }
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
  /** 一直连不上,直到这一轮自己收:每一拍都把时钟拨到点。返回起过几次、每拍说等多久。 */
  const refusedToTheEnd = async (id: string, go: () => Promise<unknown>) => {
    down = true;
    let over = false;
    const ticking = (async () => { while (!over) { ahead += 700_000; await new Promise((resolve) => setTimeout(resolve, 20)); } })();
    try { await go(); await rest(id); } finally { over = true; down = false; await ticking; }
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
      if (receipt === "refused") await refusedToTheEnd(id, () => say(id, "补风险"));
      else { next = { receipt: async () => receipt, answers: false }; await say(id, "补风险"); }
      assert.deepEqual([await status(id), said(id), (await pendingGateNote(id))?.action.text], ["failed", [], "补风险"], `${id}:没送到就还欠着`);
      assert.ok(rows(id).some((row) => row.speaker === "A" && row.notice?.includes(undeliveredNote(receipt))), `${id}:失败那一轮上看得见它没丢`);
      heard = [];
      if (how === "重启") {
        asked = [];
        for (const again of [() => resumePendingNotes(), () => tick(), () => resumePendingNotes()]) { await again(); await rest(id); }
        assert.deepEqual([asked, (await pendingGateNote(id))?.asked, await status(id)], [[], "ended", "failed"], `${id}:收了的讨论谁也不再把它叫起来`);
        // 人点了重试、执行器却没起来:这一次没问成,照样留给用户。
        next = { answers: false, onRun: () => { throw new Error("起不来"); } };
        await resumeDuet(id);
        await resumePendingNotes();
        await rest(id);
        assert.deepEqual([(await pendingGateNote(id))?.asked, asked.length], ["ended", 1], id);
        continue;
      }
      await recover(id);
      assert.deepEqual([await status(id), said(id), await pendingGateNote(id)], ["done", [expected], null], `${id}:接着谈,恰好一遍`);
      assert.ok(heard[0]?.includes(expected), `${id}:头一轮说的就是那句,不是先重跑别的`);
      const spoken = rows(id).findIndex((row) => row.speaker === "user");
      const round = rows(id)[spoken]!.round;
      const starts = rows(id).flatMap((row, index) => row.phase === "start" && row.speaker === "A" && row.round === round ? [index] : []);
      assert.ok(starts.at(-1)! > spoken, `${id}:人的话排在这一轮发言前面`);
    }
  }
  console.log("✓ 拒收、说不上来:那句还欠着、看得见;人来接都接得上,恰好一遍;重启、调度都不再把它叫起来");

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
    assert.ok(!rows("late-failed").some((row) => /没有收到|说不清/.test(row.notice ?? "")), "送到了就不说没送到");
    await seed("silent");
    next = { receipt: () => new Promise(() => {}), answers: true };
    await say("silent", "补风险");
    assert.deepEqual([await status("silent"), said("silent"), await pendingGateNote("silent")], ["done", ["补风险"], null], "答出来了就是收到了");
    assert.ok(!rows("silent").some((row) => row.notice));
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
    await settleGateNote("newer", first.id);
    const second = (await pendingGateNote("newer"))!;
    assert.equal(second.action.text, "第一句\n\n第二句", "清的是第一句,不是此刻那一列");
    await settleGateNote("newer", second.id);
    assert.equal(await pendingGateNote("newer"), null);

    // 开机那一趟扫到之后、动手之前,接口刚收下一句新的(服务这时已经在应答了)。
    const during = async (hit: (sql: string, args: unknown[]) => boolean, accept: () => Promise<unknown>, run: () => Promise<unknown>) => {
      const execute = dbClient.execute.bind(dbClient);
      let done = false;
      (dbClient as { execute: typeof execute }).execute = async (statement) => {
        if (!done && typeof statement !== "string" && hit(statement.sql, statement.args as unknown[])) { done = true; await accept(); }
        return execute(statement);
      };
      try { await run(); } finally { (dbClient as { execute: typeof execute }).execute = execute; }
      assert.ok(done, "前提:真的插在了那一步之前");
    };
    const accept = (id: string, text: string) => acceptGateNote(id, { kind: "inject", text }, null, [] as never);

    // 旧的那句早谈过了、只差清账:清账前收下的新话不能被一起清掉。
    await seed("boot-clears");
    await accept("boot-clears", "谈过的");
    const old = (await pendingGateNote("boot-clears"))!;
    appendFileSync(transcript("boot-clears"), `${JSON.stringify({ round: 2, speaker: "user", text: "谈过的", kind: "inject", noteId: old.id })}\n`);
    await during((sql, args) => /update "tasks" set "duet_pending_note" = \?/i.test(sql) && args[0] === null, () => accept("boot-clears", "刚收下的"), () => resumePendingNotes());
    assert.equal((await pendingGateNote("boot-clears"))?.action.text, "刚收下的");
    await settleGateNote("boot-clears", (await pendingGateNote("boot-clears"))!.id);

    // 旧的那句还欠着:占住锁之前跟新的并成了一句,谈的是并好的那句,恰好一遍。
    await seed("boot-joins");
    await accept("boot-joins", "先收下的");
    asked = [];
    await during((sql) => /"archived"/.test(sql) && /where "tasks"\."id" = \?/.test(sql), () => accept("boot-joins", "刚收下的"), () => resumePendingNotes().then(() => rest("boot-joins")));
    assert.deepEqual([said("boot-joins"), await pendingGateNote("boot-joins")], [["先收下的\n\n刚收下的"], null]);

    // 这个进程正拿它去问:不是上一个进程死在当中,别说「服务断开了」。
    await seed("boot-live");
    next = { answers: true, lastsMs: 60, receipt: () => new Promise((resolve) => setTimeout(() => resolve("accepted"), 30)) };
    const live = say("boot-live", "正在问的");
    for (let i = 0; i < 400 && (await pendingGateNote("boot-live"))?.asked !== "now"; i++) await new Promise((resolve) => setTimeout(resolve, 1));
    assert.equal((await pendingGateNote("boot-live"))?.asked, "now", "前提:正在问");
    await resumePendingNotes();
    await live;
    assert.deepEqual([rows("boot-live").some((row) => (row as { error?: string }).error), said("boot-live"), await status("boot-live")], [false, ["正在问的"], "done"]);
    console.log("✓ 迟到的确认、开机那一趟都只动自己那一句,不碰后来收下的");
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
    assert.ok(!rows(id).some((row) => /没有收到|说不清/.test(row.notice ?? "")), "收下了就不说没送到");
    const automatic = times("补风险");
    await resumeDuet(id);
    assert.deepEqual([automatic, times("补风险"), await status(id)], [1, 3, "done"], "重试 = A 重跑、B 补跑");
    await until(() => said(id).length === 1, "那一行没有补上");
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

  // 一行只写进去半截:带着编号也不算写成了,完整的那份照样补上;谁写半截都不连累下一条。
  for (const cut of [1, 12]) {
    const id = `torn-${cut}`;
    await seed(id);
    const line = { round: 2, speaker: "user", text: "补风险", at, kind: "ask", target: "A", noteId: `torn-note-${cut}`, tail: "............" };
    appendFileSync(transcript(id), JSON.stringify(line).slice(0, -cut));
    await db.update(tasks).set({ duetHeardLines: JSON.stringify([line]) }).where(eq(tasks.id, id));
    await resumePendingNotes();
    assert.deepEqual([(await readDuetTurns(id) as { text?: string }[]).map((row) => row.text), (await columns(id)).lines], [["[可收敛]", "[可收敛]", "补风险"], null], id);
    appendFileSync(transcript(id), '{"round":3,"speaker":"A","te');
    await say(id, "再看成本");
    const texts = (await readDuetTurns(id) as { speaker?: string; text?: string }[]).filter((row) => row.speaker === "user").map((row) => row.text);
    assert.deepEqual([texts, await status(id)], [["补风险", "再看成本"], "done"], `${id}:接在别人半截后面也读得出来`);
  }
  {
    // 重试取走「还没补上的」之后、读记录之前,补写刚好写成了:合到一起只算一条。
    const id = "merged-once";
    await seed(id);
    const line = { round: 2, speaker: "user" as const, text: "补风险", at, kind: "inject" as const, noteId: "merged-note" };
    appendFileSync(transcript(id), `${JSON.stringify({ round: 2, speaker: "A", text: "", error: "断了" })}\n`);
    await db.update(tasks).set({ duetHeardLines: JSON.stringify([line]), status: "failed" }).where(eq(tasks.id, id));
    const pending = await unrecordedLines(id);
    assert.equal(pending.length, 1, "前提:取到的时候还没补上");
    appendFileSync(transcript(id), `${JSON.stringify(line)}\n`);
    assert.equal(withUnrecorded(readRows(id), pending).filter((row) => row.noteId === "merged-note").length, 1);
    await resumeDuet(id);
    assert.deepEqual([said(id), await status(id)], [["补风险"], "done"]);
  }
  console.log("✓ 半截的一行不算写成,也不连累下一条;补写和重试撞上只留一条");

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
      await db.update(tasks).set({ duetPendingNote: left.replace(/"id":"[^"]+"/, `"id":"${dead}"`).replace(/"askedBy":"[^"]+"/, '"askedBy":"上一个进程"'), status: "failed" }).where(eq(tasks.id, dead));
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

  // ── ⑦ 明确拒收的在这一轮里接着送 ──────────────────────────────────────────
  {
    const waits = (id: string) => rows(id).flatMap((row) => {
      const message = (row as { event?: { message?: string } }).event?.message ?? "";
      return /再送/.test(message) ? [message.match(/，(.+?)(后)?再送/)![1]] : [];
    });
    const failures = (id: string) => rows(id).filter((row) => row.speaker === "A" && row.notice).length;
    const post = async (id: string, path: string) => (await full.request(`/tasks/${id}/${path}`, { method: "POST" }));
    /** 说一句、连不上,停在等第三次再送(3 秒)的空当里。 */
    const parked = async (id: string) => {
      await seed(id);
      asked = [];
      down = true;
      const going = say(id, "补风险");
      await until(() => waits(id).length === 3, `${id}:没有等着再送`);
      assert.deepEqual([await status(id), isTurnClaimed(id), isRunning(id)], ["running", true, false], `${id}:等着的时候是在跑,手上没有进程`);
      assert.equal((await pendingGateNote(id))?.asked, undefined, `${id}:明确没问到,这时进程没了,开机接着谈`);
      return { going };
    };
    /** 停下之后:连上了、调度扫了、重启了,一次都不再起。 */
    const stays = async (id: string, press: () => Promise<unknown>, going: Promise<unknown>, landed: string) => {
      const began = clock();
      await press();
      await going;
      assert.ok(clock() - began < 1_500, `${id}:等到了点才停下`);
      down = false;
      const before = asked.length;
      await tick();
      await resumePendingNotes();
      await rest(id);
      assert.deepEqual([asked.length, await status(id), said(id), (await pendingGateNote(id))?.action.text, (await pendingGateNote(id))?.asked, failures(id)],
        [before, landed, [], "补风险", "ended", 1], `${id}:停下了就不再自己动,那句还留着、刷新看得见`);
    };

    await seed("resend");
    asked = [];
    down = true;
    const going = say("resend", "补风险");
    await until(() => waits("resend").length === 2, "没有接着送");
    down = false;
    await going;
    assert.deepEqual([await status("resend"), said("resend"), await pendingGateNote("resend"), times("补风险"), failures("resend")],
      ["done", ["补风险"], null, 4, 0], "连上了就送到:拒收两次,A、B 各听一遍,不留失败的发言");

    await seed("resend-end");
    asked = [];
    await refusedToTheEnd("resend-end", () => say("resend-end", "补风险"));
    assert.deepEqual([waits("resend-end"), asked.length, failures("resend-end"), await status("resend-end")],
      [["马上", "1 秒", "3 秒", "10 秒", "30 秒", "1 分钟", "2 分钟", "5 分钟", "10 分钟", "10 分钟"], 11, 1, "failed"]);
    assert.equal((await full.request("/tasks/resend-end/stop", { method: "POST" })).status, 409, "收了就没有东西可停,也没有东西会再起");

    {
      const { going } = await parked("stop-button");
      const actions = await (await full.request("/tasks/stop-button/actions")).json() as { stop: { ok: boolean } };
      assert.equal(actions.stop.ok, true, "等着的时候停止按钮在");
      assert.ok(rows("stop-button").some((row) => (row as { event?: { message?: string } }).event?.message?.includes("（登录失效了）")), "等着的时候看得见为什么没送到");
      const live: string[] = [];
      const off = bus.subscribe((event) => {
        if ((event as { taskId?: string }).taskId !== "stop-button") return;
        if (event.type === "duet.progress") live.push(event.phase);
        if (event.type === "agent.event" && event.event.kind === "system") live.push(event.event.text);
        if (event.type === "task.status") live.push(event.status);
      });
      await stays("stop-button", async () => assert.equal((await post("stop-button", "stop")).status, 200), going, "canceled");
      off();
      assert.ok(live.some((one) => one.includes("它还留着")) && live.includes("end"), "开着的页面也收到这一轮的收尾");
      await resumeDuet("stop-button");
      assert.deepEqual([said("stop-button"), await pendingGateNote("stop-button"), await status("stop-button")], [["补风险"], null, "done"], "停下之后人点重试,照样送到");
    }
    {
      const { groups } = await import("../src/db/schema.js");
      const { pauseGroup } = await import("../src/scheduler.js");
      await db.insert(groups).values({ id: "g", projectId: "p", name: "组", mode: "parallel", paused: false, createdAt: at } as never);
      const { going } = await parked("group-pause");
      await db.update(tasks).set({ groupId: "g" }).where(eq(tasks.id, "group-pause"));
      await stays("group-pause", () => pauseGroup("g"), going, "paused");
      asked = [];
      assert.ok((await full.request("/groups/g/run", { method: "POST" })).ok);
      await until(async () => await status("group-pause") === "done" && !isTurnClaimed("group-pause"), "分组继续没有接着谈");
      assert.deepEqual([said("group-pause"), await pendingGateNote("group-pause"), times("补风险"), asked.length], [["补风险"], null, 2, 3],
        "继续之后从停下处接着:那句 A、B 各听一遍,再合一次稿,不重开场也不多吵一轮");
    }

    // 失败正在落位的时候按停止:停止答应了,迟到的失败盖不过去,也没有谁再把它叫起来。
    {
      const id = "stop-vs-failure";
      await seed(id);
      asked = [];
      next = { receipt: async () => "unknown", answers: false };
      const execute = dbClient.execute.bind(dbClient);
      let stopped: Promise<Response> | null = null;
      (dbClient as { execute: typeof execute }).execute = async (statement) => {
        // endAsking 是失败收尾的头一笔:停止就按在它和落位之间。
        const result = await execute(statement);
        if (!stopped && typeof statement !== "string" && /\$\.asked', 'ended'/.test(statement.sql) && !isRunning(id)) {
          stopped = post(id, "stop");
          await until(async () => (await execute({ sql: "SELECT status FROM tasks WHERE id = ?", args: [id] })).rows[0]!.status === "canceled", "停止没有落位");
        }
        return result;
      };
      try { await say(id, "补风险"); } finally { (dbClient as { execute: typeof execute }).execute = execute; }
      assert.ok(stopped, "前提:停止按在了收尾当中");
      assert.equal((await (stopped as Promise<Response>)).status, 200);
      const before = asked.length;
      await tick();
      await resumePendingNotes();
      await rest(id);
      assert.deepEqual([await status(id), asked.length], ["canceled", before]);
    }

    // 上一个进程死在问的当中,开机还没扫到,人先点了重试:这一次没起来、或者被拒收,都证明不了上一次没送到。
    for (const how of ["起不来", "被拒收"] as const) {
      const id = `crashed-${how}`;
      await seed(id);
      await acceptGateNote(id, { kind: "inject", text: "补风险" }, null, [] as never);
      await db.update(tasks).set({ status: "failed", duetPendingNote: JSON.stringify({ ...await pendingGateNote(id), asked: "now", askedBy: "上一个进程" }) }).where(eq(tasks.id, id));
      asked = [];
      if (how === "起不来") {
        next = { answers: false, onRun: () => { throw new Error("起不来"); } };
        await resumeDuet(id);
      } else {
        down = true;
        const going = resumeDuet(id);
        await until(() => waits(id).length === 3, "没有等着再送");
        assert.equal((await pendingGateNote(id))?.asked, "ended", "等着的当中进程没了,开机也不自己去问");
        await post(id, "stop");
        await going;
        down = false;
      }
      const before = asked.length;
      await resumePendingNotes();
      await tick();
      await rest(id);
      assert.deepEqual([asked.length, (await pendingGateNote(id))?.asked], [before, "ended"], id);
    }

    console.log("✓ 明确拒收的在这一轮里接着送:连上了恰好一遍;等着的时候停止、暂停当场拦得住;一轮收了谁也不再把它叫起来");
  }

  // ── ⑨ 重启打断的那一句,有着落之前一直有人管 ──────────────────────────────
  {
    const execute = dbClient.execute.bind(dbClient);
    const query = (statement: Parameters<typeof execute>[0]) => typeof statement === "string" ? statement : statement.sql;
    /** 恢复途中 `hit` 的那几下读不出来;给了 `id` 就只认读这一场的,别的讨论不受影响。 */
    const failing = (hit: (sql: string) => boolean, times: number, id?: string) => {
      const seen = { broke: 0 };
      (dbClient as { execute: typeof execute }).execute = async (statement) => {
        if (seen.broke < times && hit(query(statement)) && (!id || JSON.stringify(statement).includes(`"${id}"`))) { seen.broke++; throw new Error("一时读不出来"); }
        return execute(statement);
      };
      return seen;
    };
    const mend = () => { (dbClient as { execute: typeof execute }).execute = execute; };
    const interrupted = async (id: string) => { await seed(id); await acceptGateNote(id, { kind: "inject", text: "补风险" }, null, [] as never); asked = []; };
    /** 之后只剩调度那几趟巡检。 */
    const picked = async (id: string) => {
      await until(async () => { await sweepPendingNotes().catch(() => {}); return await status(id) === "done" && !isTurnClaimed(id); }, `${id}:没人接着谈了`);
      assert.deepEqual([said(id), await pendingGateNote(id), times("补风险")], [["补风险"], null, 2], `${id}:恰好一遍`);
    };
    const stoppable = async (id: string) => ((await (await full.request(`/tasks/${id}/actions`)).json()) as { stop: { ok: boolean } }).stop.ok;

    for (const [id, hit, count] of [
      ["boot-list", (sql) => /"duet_pending_note" is not null/i.test(sql), 2],
      ["boot-look", (sql) => /^select "duet_pending_note" from "tasks" where/i.test(sql), 1],
      ["boot-claim", (sql) => /^select "archived" from "tasks"/i.test(sql), 2],
    ] as [string, (sql: string) => boolean, number][]) {
      await interrupted(id);
      const seen = failing(hit, count, id === "boot-list" ? undefined : id);
      try {
        await resumePendingNotes().catch(() => {});
        await until(async () => { if (seen.broke < count) await sweepPendingNotes().catch(() => {}); return seen.broke === count; }, `${id}:前提,故障没有落在那一步`);
        await picked(id);
      } finally { mend(); }
    }

    // 锁正忙:让开了再接。用户自己的那一轮占着的话,它收了就由用户定,不再抢着谈。
    await interrupted("boot-busy");
    const { claimOwnTurn, releaseTurn } = await import("../src/turn-lock.js");
    const other = claimOwnTurn("boot-busy", "duet")!;
    await resumePendingNotes();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(asked.length, 0);
    releaseTurn("boot-busy", other);
    await picked("boot-busy");

    // 还没接上的时候用户按停止:有得停,停了就不再接。
    await interrupted("boot-stop");
    failing((sql) => /^select "archived" from "tasks"/i.test(sql), 1, "boot-stop");
    try {
      await resumePendingNotes();
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(await stoppable("boot-stop"), true, "会自己接着谈,就停得了");
      assert.equal((await full.request("/tasks/boot-stop/stop", { method: "POST" })).status, 200);
      await resumePendingNotes();
      await rest("boot-stop");
      assert.deepEqual([await status("boot-stop"), asked.length, (await pendingGateNote("boot-stop"))?.action.text, await stoppable("boot-stop")], ["canceled", 0, "补风险", false]);
    } finally { mend(); }

    // CLI 刚起来、「在跑」还没落下的那一下按停止:盖不过去。
    await interrupted("boot-stop-late");
    let pressed: Promise<Response> | null = null;
    next = { answers: true, lastsMs: 50, onRun: () => { pressed = Promise.resolve(full.request("/tasks/boot-stop-late/stop", { method: "POST" })); } };
    await resumePendingNotes();
    await until(() => !!pressed, "没有起来");
    assert.equal((await pressed!).status, 200);
    await rest("boot-stop-late");
    await until(async () => await status("boot-stop-late") === "canceled", "停了又被盖回去");
    assert.ok(asked.length <= 1, "停了之后没有再起");

    // 停止已经写成、却没杀到正在起的进程:讨论不把它盖回「在跑」。
    await interrupted("boot-stop-written");
    next = { answers: true, lastsMs: 50, onRun: () => { void execute("update tasks set status = 'canceled' where id = 'boot-stop-written'"); } };
    await resumePendingNotes();
    await until(() => asked.length > 0, "没有起来");
    await rest("boot-stop-written");
    assert.deepEqual([await status("boot-stop-written"), asked.length], ["canceled", 1]);

    // 接手了、CLI 还没起来:从占住回合到落成「在跑」,哪一步都停得了,停了就不再起。
    /** 恢复走到 `hit` 那一步时停住,用户按停止并且已经写成,这才往下走;`breaks` = 那一步本身接着还出错。 */
    const stopAt = async (id: string, hit: (sql: string) => boolean, go: () => Promise<unknown>, breaks = false) => {
      let offered: boolean | null = null;
      let stop: Promise<Response> | null = null;
      (dbClient as { execute: typeof execute }).execute = async (statement) => {
        if (stop || offered !== null || !hit(query(statement))) return execute(statement);
        offered = false;
        const result = await execute(statement);
        offered = await stoppable(id);
        stop = Promise.resolve(full.request(`/tasks/${id}/stop`, { method: "POST" }));
        await until(async () => (await execute(`select status from tasks where id = '${id}'`)).rows[0]!.status === "canceled", `${id}:停止没写成`);
        if (breaks) throw new Error("一时读不出来");
        return result;
      };
      try {
        await go();
        await until(() => !!stop, `${id}:前提,没有走到那一步`);
        assert.deepEqual([offered, (await stop!).status], [true, 200], `${id}:停止入口一直在`);
        await rest(id);
      } finally { mend(); }
      assert.deepEqual([await status(id), asked.length, (await pendingGateNote(id))?.action.text, await stoppable(id)], ["canceled", 0, "补风险", false], id);
    };
    const project = (sql: string) => /^select .* from "projects" where/i.test(sql);
    await interrupted("stop-asking");
    await stopAt("stop-asking", (sql) => /json_set.*'\$\.asked', 'now'/.test(sql), resumePendingNotes);
    await interrupted("stop-loading");
    await stopAt("stop-loading", project, resumePendingNotes);
    // 停下和准备时出错撞在一起:停了就是停了,不落成失败,也不另报一次「没能接着谈」。
    await interrupted("stop-broken");
    await stopAt("stop-broken", project, resumePendingNotes, true);
    assert.ok(!rows("stop-broken").some((row) => (row as { error?: string }).error), "没有多出一行失败");
    await interrupted("stop-broken-late");
    let marked = false;
    await stopAt("stop-broken-late", (sql) => { marked ||= /json_set.*'\$\.asked', 'now'/.test(sql); return marked && /^select "status", "stage", "handoff"/i.test(sql); }, resumePendingNotes, true);
    assert.notEqual((await pendingGateNote("stop-broken-late"))?.asked, "now", "压根没起来,就不留「正在问」");
    await interrupted("stop-broken-manual");
    await stopAt("stop-broken-manual", project, () => resumeAtGate("stop-broken-manual", { kind: "inject", text: "补风险" }), true);

    // 接手之后停在门口等人裁决的,是一场正常的讨论,没有东西可停。
    await interrupted("boot-gate");
    await db.update(tasks).set({ duet: JSON.stringify({ ...JSON.parse((await db.select().from(tasks).where(eq(tasks.id, "boot-gate")))[0]!.duet!), gateG1: "on" }) }).where(eq(tasks.id, "boot-gate"));
    await resumePendingNotes();
    await until(async () => await status("boot-gate") === "awaiting_review" && rows("boot-gate").some((row) => (row as { open?: boolean }).open), "没有走到门口");
    assert.equal(await stoppable("boot-gate"), false);

    // 占到锁、却没能起来:这一轮已经收了,留一行说清楚,等用户定。
    await interrupted("boot-no-start");
    next = { answers: false, onRun: () => { throw new Error("找不到命令"); } };
    await resumePendingNotes();
    await rest("boot-no-start");
    assert.deepEqual([await status("boot-no-start"), (await pendingGateNote("boot-no-start"))?.asked, await stoppable("boot-no-start")], ["failed", "ended", false]);
    assert.match((rows("boot-no-start").at(-1) as { error?: string }).error ?? "", /找不到命令。它还留着/);
    // 收了口的那一场也一样;人点重试是接着谈那句,不从头再开一场。
    await interrupted("boot-closed");
    await db.update(tasks).set({ status: "done", duetRun: JSON.stringify({ from: 0, since: null, ended: true }) }).where(eq(tasks.id, "boot-closed"));
    next = { answers: false, onRun: () => { throw new Error("找不到命令"); } };
    await resumePendingNotes();
    await until(async () => await status("boot-closed") === "failed" && !isTurnClaimed("boot-closed"), "没有记失败");
    asked = [];
    await resumeDuet("boot-closed");
    assert.deepEqual([await status("boot-closed"), said("boot-closed"), times("补风险"), asked.length], ["done", ["补风险"], 2, 3]);
    console.log("✓ 重启打断的那一句:清点、查看、占锁哪一步一时不成都接得上,恰好一遍;还没接上时也停得了");
  }

  // ── ⑧ 补写没写成的时候刷新页面 ────────────────────────────────────────────
  {
    const id = "page";
    await seed(id);
    next = { answers: true, onRun: () => block(id) };
    await say(id, "补风险");
    const shown = async () => (await readDuetTurns(id) as { speaker?: string; text?: string }[]).filter((row) => row.speaker === "user").map((row) => row.text);
    assert.deepEqual(await shown(), ["补风险"], "记录里还没有,页面上也看得见自己说过什么");
    unblock(id);
    await until(async () => said(id).length === 1, "没有补上");
    assert.deepEqual(await shown(), ["补风险"], "补上了只算一条");
    console.log("✓ 收下的话还在补写时刷新,看得见,且只有一条");
  }
} catch (error) {
  failure = error;
} finally {
  clearInterval(alive);
  await releaseTmpDb();
  rmSync(root, { recursive: true, force: true });
}
if (failure) {
  console.error(failure);
  process.exit(1);
}
process.exit(0);
