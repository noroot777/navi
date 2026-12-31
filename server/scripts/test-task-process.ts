// 手机要的执行过程（server/src/task-process/）：每一回合有哪几行、摆在哪儿、说什么，点开有哪几步，
// 以及跑着的时候只给新的那一截。跑：npm -w server run test:task-process
import "./isolated-data.js";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import type { AgentEvent } from "@navi/shared";
import { eventCuts } from "../../shared/src/conversation/eventCuts.ts";
import { stableBlockBoundary } from "@navi/shared/markdown-images";
import { db, ensureSchema } from "../src/db/index.js";
import { projects, sessions, sessionTurns, tasks } from "../src/db/schema.js";
import { trackSessionWaiting } from "../src/session-waiting.js";
import { claimDrafting, clearDrafting, sessionDrafting, trackDrafting } from "../src/task-process/drafting.js";
import type { ProcessTurn } from "../src/task-process/outline.js";
import { mountTaskProcessRoutes } from "../src/task-process/routes.js";
import { createTasks } from "../src/task-store.js";
import { sessionTracePath, sessionTranscriptPath, TURN_SENTINEL, type SessionTraceEvent } from "../src/transcript.js";

await ensureSchema();
await db.insert(projects).values({ id: "p", name: "p", repoPath: "/tmp/p", createdAt: new Date().toISOString() });
const api = new Hono();
mountTaskProcessRoutes(api);

const T0 = Date.parse("2026-12-01T08:00:00.000Z");
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

/** 一条会话的两份落盘文件，照服务端写的样子一笔笔写（带记录号，见 transcript-identity.ts）。 */
async function session(taskId: string, id = `${taskId}-s`) {
  const stamp = at(0);
  if (!(await db.select().from(tasks).where(eq(tasks.id, taskId))).length) {
    await createTasks([{ id: taskId, projectId: "p", title: taskId, body: "x", mode: "single", status: "running", agentType: "claude", useWorktree: false, workflowMode: "free", createdAt: stamp, updatedAt: stamp }]);
  }
  await db.insert(sessions).values({ id, taskId, agentType: "claude", executor: "claude", role: "single", startedAt: stamp, turnStartedAt: stamp } as typeof sessions.$inferInsert);
  const md = sessionTranscriptPath(taskId, id), trace = sessionTracePath(taskId, id);
  mkdirSync(dirname(md), { recursive: true });
  writeFileSync(md, "");
  let seq = 0, clock = 0, turn = stamp;
  let prose: { seq: number; offset: number } | null = null, last: { seq: number; offset: number } | null = null;
  const line = (value: object) => { prose = null; appendFileSync(md, `\n${TURN_SENTINEL}${JSON.stringify(value)}\n`); };
  return {
    id, md, trace,
    async start() {
      turn = at(clock += 1);
      last = null;
      await db.insert(sessionTurns).values({ sessionId: id, taskId, startedAt: turn });
      await db.update(sessions).set({ turnStartedAt: turn, endedAt: null }).where(eq(sessions.id, id));
      return turn;
    },
    say(text: string) {
      if (!prose) {
        const mine = seq++;
        line({ t: "agent", seq: mine, turnStartedAt: turn, at: at(clock += 1) });
        prose = { seq: mine, offset: 0 };
      }
      appendFileSync(md, text);
      prose.offset += text.length;
      last = { ...prose };
    },
    step(event: SessionTraceEvent) {
      appendFileSync(trace, `${JSON.stringify({ at: at(clock += 1), turnStartedAt: turn, seq: seq++, textAt: last, event })}\n`);
    },
    run(command: string) { this.step({ kind: "tool", name: "Bash", detail: JSON.stringify({ command }) }); },
    read(file: string) { this.step({ kind: "tool", name: "Read", detail: JSON.stringify({ file_path: file }) }); },
    hear(text: string, more: object = {}) { line({ t: "user", agent: "claude", text, at: at(clock += 1), seq: seq++, turnStartedAt: null, ...more }); },
    async end(outcome = "completed") {
      const now = at(clock += 1);
      line({ t: "agentEnd", at: now, seq: seq++, turnStartedAt: turn });
      await db.update(sessionTurns).set({ endedAt: now, outcome }).where(eq(sessionTurns.startedAt, turn));
      await db.update(sessions).set({ endedAt: now, exitStatus: 0 }).where(eq(sessions.id, id));
    },
  };
}

type Reply = { cursor: string; keep: number; lines: number; turns: ProcessTurn[]; waiting: string | null; texts: Record<string, string> };
const get = async (path: string) => { const res = await api.request(path); return { status: res.status, text: await res.text() }; };
const json = async <T>(path: string): Promise<T> => { const { status, text } = await get(path); assert.equal(status, 200, `${path} → ${status} ${text}`); return JSON.parse(text) as T; };
const ask = (task: string, have = "") => json<Reply>(`/tasks/${task}/process?have=${encodeURIComponent(have)}`);
type Page = { total: number; rev: string; from: number; rows: ({ id: string } & Record<string, unknown>)[] };
const steps = (task: string, turn: string, line: string, from: number | null = 0, count?: number) =>
  json<Page>(`/tasks/${task}/process/steps?turn=${encodeURIComponent(turn)}&line=${line}${from === null ? "" : `&from=${from}`}${count ? `&count=${count}` : ""}`);
const step = (task: string, turn: string, line: string, id: string) =>
  `/tasks/${task}/process/step?turn=${encodeURIComponent(turn)}&line=${line}&id=${encodeURIComponent(id)}`;
const said = (turn: ProcessTurn) => turn.lines.map((line) => [line.id, line.chars, line.text]);
/** 跑着的时候服务算完一次会歇一会儿（answer.ts 的 REST），刚写进去的要等它下一次算。 */
async function soon<T>(work: () => Promise<T>): Promise<T> {
  for (const until = Date.now() + 15_000; ;) {
    try { return await work(); } catch (error) { if (Date.now() > until) throw error; }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
const settle = (task: string) => db.update(tasks).set({ status: "done" }).where(eq(tasks.id, task));

// ── 收了口的回合：最后一次动手之前的一切（连同途中的话）收成一行，结论留在外面 ──────────
{
  const s = await session("settled");
  await s.start();
  s.say("先看现有的通知怎么写。\n\n");
  s.run("npm test -- --watch=false");
  s.read("/repo/a.ts");
  s.say("改这里。\n\n");
  s.step({ kind: "tool", name: "Edit", detail: JSON.stringify({ file_path: "/repo/a.ts", old_string: "x", new_string: "y" }) });
  s.say("改好了，测试通过。");
  s.step({ kind: "tool", name: "mcp__navi__complete_task", detail: "{}" });
  await s.end();
  await settle("settled");
  const { turns, waiting } = await ask("settled");
  assert.equal(turns.length, 1);
  const [turn] = turns as [ProcessTurn];
  assert.deepEqual(said(turn), [["fold", "先看现有的通知怎么写。改这里。".length, "读了 1 个文件，改了 1 个，跑了 1 条命令，另有 1 步"]]);
  assert.equal(turn.lines[0]!.folds, true, "途中的话收在折叠里，手机不该再画在外面");
  assert.deepEqual(turn.segments, [0], "正文归哪几段");
  assert.ok(turn.endedAt);
  assert.equal(waiting, null);

  const { rows, total } = await steps("settled", turn.id, "fold");
  assert.equal(total, 6);
  assert.deepEqual(rows.map((row) => row.prose ?? `${row.icon} ${row.verb} ${row.object ?? ""}`.trim()), [
    "先看现有的通知怎么写。", "run 跑 npm test -- --watch=false", "read 读 /repo/a.ts", "改这里。", "edit 改 /repo/a.ts", "other 确认完成",
  ]);
  const detail = await json<{ fields: [string, string][]; raw: string | null }>(step("settled", turn.id, "fold", rows[2]!.id));
  assert.deepEqual(detail.fields, [["文件", "/repo/a.ts"]]);
  assert.match(detail.raw ?? "", /file_path/);
}

// ── 还在跑：摊着，最后一行说此刻在做什么、点开是到目前为止的每一步；每次只给新的 ──────
{
  const s = await session("live");
  await s.start();
  const { turns: none, waiting } = await ask("live");
  assert.deepEqual([none.length, waiting], [0, "还在想"], "一步都没有时说在想");
  s.say("先跑一遍。\n\n");
  s.run("npm run build");
  s.say("过了，再读。\n\n");
  s.read("/repo/ReplyBox.tsx");
  let held = await soon(async () => {
    const now = await ask("live");
    assert.deepEqual(now.turns.map(said), [[["1", 5, "跑了 npm run build"], ["now", 11, "正在读 ReplyBox.tsx"]]]);
    return now;
  });
  assert.equal(held.waiting, null, "开口以后不再说在想");
  const turn = held.turns[0]!;
  assert.equal(turn.endedAt, null);
  assert.deepEqual((await steps("live", turn.id, "now")).rows.map((row) => row.object), ["npm run build", "/repo/ReplyBox.tsx"]);

  // 又做了一步：回来的只有变了的那一行。
  s.run("npm test");
  const more = await soon(async () => {
    const now = await ask("live", held.cursor);
    assert.deepEqual(said(now.turns[0]!), [["now", 11, "正在跑 npm test"]]);
    return now;
  });
  assert.deepEqual([more.keep, more.lines], [0, 1]);

  // 在写回答了：那一行换成过去式。
  s.say("都过了");
  await soon(async () => {
    const line = (await ask("live", more.cursor)).turns[0]!.lines.at(-1)!;
    assert.deepEqual([line.text, line.live], ["读了 1 个文件，跑了 1 条命令", undefined]);
  });

  // 上游抖了一下。
  const retry: SessionTraceEvent = { kind: "error", message: "上游返回 502，正在重试", level: "notice", affectsTurn: false };
  s.step(retry);
  trackSessionWaiting(s.id, s, turn.at, retry as AgentEvent);
  await soon(async () => {
    const { rev, ...line } = (await ask("live")).turns[0]!.lines.at(-1)!;
    assert.deepEqual(line, { id: "now", chars: 14, text: "上游返回 502，正在重试", tone: "notice", live: true });
    assert.equal(rev, (await steps("live", turn.id, "now")).rev, "那一行的版本就是点开那几行的版本");
  });
  trackSessionWaiting(s.id, s, turn.at, { kind: "tool", name: "Bash" } as AgentEvent);

  // 正在生成一大步：它自己一行，前一步退回成一步。
  const drafting: AgentEvent = { kind: "drafting", tool: "Write", target: "方案.md", chars: 8240, since: at(0) };
  claimDrafting(s.id, s, turn.at);
  trackDrafting(s.id, s, drafting);
  await soon(async () => {
    const lines = (await ask("live")).turns[0]!.lines;
    assert.deepEqual([lines.at(-2)!.id, lines.at(-1)!.text], ["3", "正在写 方案.md · 已写 8,240 字"]);
  });
  // 它还在写的时候又做完一步：id 没换，版本换了；从手上最后一行接得上。
  const before = await steps("live", turn.id, "3");
  s.run("npm run lint:fix");
  await soon(async () => {
    const line = (await ask("live")).turns[0]!.lines.find((one) => one.id === "3")!;
    assert.notEqual(line.rev, before.rev);
    const after = await steps("live", turn.id, "3", before.total - 1);
    assert.deepEqual([after.total, after.rev, after.rows[0]!.id], [before.total + 1, line.rev, before.rows.at(-1)!.id]);
  });
  // 换了一台接着写：旧那台迟到的几笔撤不掉新的，过了那一回合的也不算。
  const old = {};
  const late: AgentEvent[] = [{ kind: "text", text: "x" }, { ...drafting, target: "旧的.md" }];
  for (const event of late) trackDrafting(s.id, old, event);
  clearDrafting(s.id, old);
  assert.deepEqual([sessionDrafting(s.id, turn.at), sessionDrafting(s.id, at(99))], [drafting, null]);
  trackDrafting(s.id, s, { kind: "text", text: "x" });
  // 新的刚接手、还没出声，旧的也插不进来。
  for (const event of late) {
    trackDrafting(s.id, old, event);
    assert.equal(sessionDrafting(s.id, turn.at), null);
  }

  s.run("npm run lint");
  held = await soon(async () => {
    const now = await ask("live");
    assert.equal(now.turns[0]!.lines.at(-1)!.text, "正在跑 npm run lint");
    return now;
  });
  s.say("。");
  await s.end();
  await settle("live");
  const done = await ask("live", held.cursor);
  assert.deepEqual([done.keep, done.lines, done.turns[0]!.lines.map((line) => line.id)], [0, 0, ["fold"]], "收口：摊着的几行换成一行");
  assert.equal(done.turns[0]!.id, turn.id, "还是那一回合，手机展开着的不该合上");
}

// ── 前面收了口的回合不重发 ───────────────────────────────────────────────
{
  const s = await session("many");
  for (let turn = 0; turn < 3; turn += 1) {
    if (turn) s.hear(`第 ${turn + 1} 句`);
    await s.start();
    s.run(`echo ${turn}`);
    s.say("好。");
    if (turn < 2) await s.end();
  }
  const first = await ask("many");
  assert.equal(first.turns.length, 3);
  const next = await ask("many", first.cursor);
  assert.deepEqual([next.keep, next.turns.length], [2, 1]);
  assert.equal((await ask("many", "2.0.wrong.wrong")).turns.length, 3, "手上那份对不上就全给");
}

// ── 只有过程、没有正文 ─────────────────────────────────────────────────
{
  const s = await session("silent");
  s.hear("清一下");
  await s.start();
  s.run("rm -rf dist");
  s.run("ls");
  await s.end();
  await settle("silent");
  const [turn] = (await ask("silent")).turns as [ProcessTurn];
  assert.deepEqual([turn.segments, turn.after, said(turn)], [[], 0, [["0", 0, "跑了 2 条命令"]]]);
}

// ── 失败、思考、压缩、重试各说各的 ────────────────────────────────────────
{
  const s = await session("mixed");
  await s.start();
  s.step({ kind: "thinking", text: "先想" });
  s.step({ kind: "thinking", text: `清楚。${"很长的一段思考。".repeat(60)}` });
  s.step({ kind: "error", message: "上游返回 502，正在重试（第 1 次）", level: "notice", affectsTurn: false });
  s.step({ kind: "error", message: "上游返回 502，正在重试（第 2 次）", level: "notice", affectsTurn: false });
  s.step({ kind: "error", message: "上下文已压缩", level: "notice", compaction: "done", affectsTurn: false });
  s.run("npm test");
  s.say("没修好。");
  s.step({ kind: "error", message: "进程异常退出" });
  await s.end("failed");
  await settle("mixed");
  const [turn] = (await ask("mixed")).turns as [ProcessTurn];
  assert.equal(turn.lines[0]!.tone, "error");
  const { rows } = await steps("mixed", turn.id, "fold");
  assert.deepEqual(rows.map((row) => row.icon), ["thinking", "notice", "compaction", "run", "error"]);
  assert.equal(rows[0]!.more, true, "一行装不下的思考能点开");
  assert.match(String(rows[1]!.object), /共 2 次/);
  const thought = await json<{ fields: unknown[]; raw: string }>(step("mixed", turn.id, "fold", rows[0]!.id));
  assert.deepEqual([thought.fields, thought.raw.startsWith("先想清楚。")], [[], true]);
}

// ── 计划书夹在两步中间：它自己一段全文，还在跑的只有最后那一行 ─────────────────
{
  const s = await session("planned");
  await s.start();
  s.run("ls");
  s.step({ kind: "plan", id: "p1", text: "# 先改甲", status: "complete" } as SessionTraceEvent);
  s.read("/repo/a.ts");
  assert.deepEqual((await ask("planned")).turns[0]!.lines.map((line) => [line.id, line.plan ?? line.text, line.live]), [["0", "跑了 ls", undefined], ["0.1", "# 先改甲", undefined], ["now", "正在读 a.ts", true]]);
}

// ── 哨兵叫醒并回等它的那一回合 ──────────────────────────────────────────
{
  const s = await session("woken");
  await s.start();
  s.step({
    kind: "tool", name: "mcp__navi__start_monitor", detail: JSON.stringify({ command: "sleep 9" }),
    monitorId: "m1",
  } as SessionTraceEvent);
  s.say("等构建。");
  await s.end();
  const wake = { version: 1, events: [{ kind: "ended", monitorId: "m1", source: "哨兵「构建」", body: "EXIT=0" }], omittedEvents: 0 };
  s.hear("【哨兵事件】哨兵「构建」（monitorId=m1）\nEXIT=0", { by: "system", monitorWake: wake });
  await s.start();
  s.say("构建过了。");
  await s.end();
  await settle("woken");
  const { turns } = await ask("woken");
  const owner = turns.find((turn) => turn.segments.includes(1));
  assert.ok(owner, "叫醒那一句归进了某一回合，手机上不再单独摆一条");
  assert.ok(owner.segments.includes(2), "醒来说的话跟它在一起");
}

// ── 执行过程坏了、丢了：会话照常，只是没有这一行 ────────────────────────────
for (const [task, damage] of [
  ["torn", (path: string) => appendFileSync(path, "{\"at\":\"2026")],
  ["broken", (path: string) => writeFileSync(path, `not json\n${readFileSync(path, "utf8")}`)],
  ["gone", () => {}],
] as const) {
  const s = await session(task);
  await s.start();
  if (task !== "gone") s.run("ls");
  s.say("好。");
  await s.end();
  await settle(task);
  damage(s.trace);
  assert.deepEqual((await ask(task)).turns, [], `${task} 不该报错，也不该猜`);
}

// ── 文件被就地改写（删消息）：不能接着旧的往下读 ────────────────────────────
{
  const s = await session("redacted");
  await s.start();
  for (const name of ["one", "two", "three"]) s.run(`echo ${name}`);
  const was = (await ask("redacted")).turns[0]!.id;
  const old = await steps("redacted", was, "now");
  assert.equal(old.total, 3);
  const kept = readFileSync(s.trace, "utf8").split("\n").filter((line) => !line.includes("echo two"));
  writeFileSync(s.trace, `${kept.join("\n")}${JSON.stringify({ at: at(90), turnStartedAt: at(1), seq: 90, textAt: null, event: { kind: "tool", name: "Bash", detail: JSON.stringify({ command: `echo ${"long".repeat(200)}` }) } })}\n`);
  const [turn] = (await ask("redacted")).turns as [ProcessTurn];
  await soon(async () => assert.deepEqual((await steps("redacted", turn.id, "now")).rows.map((row) => String(row.object).slice(0, 10)), ["echo one", "echo three", "echo longl"]));
  const { rows } = await steps("redacted", turn.id, "now");
  assert.deepEqual([rows[0]!.id === old.rows[0]!.id, rows[1]!.id === old.rows[2]!.id], [true, false], "前面少了一步，后面那步就不是原来那个位置了");
  // 列表还是旧的那份时点开一步：认内容，不认第几行；删掉的就说没有，不拿别的顶。
  const opened = async (n: number) => (await json<{ fields: [string, string][] }>(step("redacted", turn.id, "now", old.rows[n]!.id))).fields[0]![1];
  assert.deepEqual([await opened(0), await opened(2)], ["echo one", "echo three"]);
  assert.equal((await get(step("redacted", turn.id, "now", old.rows[1]!.id))).status, 404);
}

// ── 一步自己还在长（思考越写越长）：手上那份旧一点也点得开，给的是此刻的 ──────────────
{
  const s = await session("growing");
  await s.start();
  s.run("ls");
  s.step({ kind: "thinking", text: `先想${"很长".repeat(200)}` });
  const [turn] = (await ask("growing")).turns as [ProcessTurn];
  const { rows } = await steps("growing", turn.id, "now");
  s.step({ kind: "thinking", text: "清楚了。" });
  await soon(async () => {
    const { raw } = await json<{ raw: string }>(step("growing", turn.id, "now", rows[1]!.id));
    assert.ok(raw.endsWith("清楚了。"));
  });
}

// ── 点开的那一步被删了：说没有，不拿它后面那条思考顶（没有号的老记录也一样）─────────────
for (const numbered of [true, false]) {
  const task = `removed-${numbered}`;
  const s = await session(task);
  await s.start();
  s.run("echo expected");
  s.step({ kind: "thinking", text: "跟那条命令不相干的一段思考。".repeat(60) });
  s.run("echo after");
  const strip = (keep: (line: string) => boolean) => writeFileSync(s.trace, `${readFileSync(s.trace, "utf8").split("\n").filter((line) => line && keep(line)).map((line) => {
    const { seq, textAt, ...entry } = JSON.parse(line) as Record<string, unknown>;
    return JSON.stringify(numbered ? { ...entry, seq, textAt } : entry);
  }).join("\n")}\n`);
  strip(() => true);
  await s.end();
  await settle(task);
  const [turn] = (await ask(task)).turns as [ProcessTurn];
  const { rows } = await steps(task, turn.id, turn.lines[0]!.id);
  assert.equal(rows.length, 3);
  strip((line) => !line.includes("echo expected"));
  assert.equal((await steps(task, turn.id, turn.lines[0]!.id)).total, 2);
  assert.equal((await get(step(task, turn.id, turn.lines[0]!.id, rows[0]!.id))).status, 404);
  const after = await json<{ fields: [string, string][] }>(step(task, turn.id, turn.lines[0]!.id, rows[2]!.id));
  assert.equal(after.fields[0]![1], "echo after", "前面少了一步，后面那步还是它");
}

// ── 只有参数不一样的两步是两个版本；一步都不剩了也是一个版本 ─────────────────────
{
  const s = await session("agents");
  const spawn = (prompt: string) => ({
    kind: "tool", name: "Agent", detail: "查一下",
    nativeWork: { type: "call", id: "n1", name: "Agent", input: { description: "查一下", prompt } },
  } as unknown as SessionTraceEvent);
  await s.start();
  s.run("ls");
  s.step(spawn("读甲"));
  await s.end();
  await settle("agents");
  const [turn] = (await ask("agents")).turns as [ProcessTurn];
  const line = turn.lines[0]!;
  const was = await steps("agents", turn.id, line.id);
  const read = async (id: string) => (await get(step("agents", turn.id, line.id, id))).text;
  assert.match(await read(was.rows[1]!.id), /读甲/);
  writeFileSync(s.trace, readFileSync(s.trace, "utf8").replace("读甲", "读乙"));
  const now = (await ask("agents")).turns[0]!.lines[0]!;
  assert.equal(now.text, line.text);
  assert.notEqual(now.rev, line.rev, "参数变了，开着的那份得跟上");
  assert.match(await read(was.rows[1]!.id), /读乙/, "还是那一步，给的是它此刻的参数");
}

// ── 收了尾的会话后来被改过：正文的版本跟着变，过程一个字没变也认得出来 ─────────────────
{
  const s = await session("edited");
  await s.start();
  s.run("ls");
  s.say("好了。");
  assert.deepEqual((await ask("edited")).texts, {}, "还在写的不给版本，手机每次都读");
  await s.end();
  await settle("edited");
  const was = await ask("edited");
  assert.ok(was.texts[s.id]);
  assert.deepEqual((await ask("edited", was.cursor)).texts, was.texts);
  writeFileSync(s.md, readFileSync(s.md, "utf8").replace("好了。", "成了。"));
  const now = await ask("edited");
  assert.deepEqual(now.turns, was.turns);
  assert.notEqual(now.texts[s.id], was.texts[s.id]);
}

// ── 几兆的执行过程：出门的只有几句话，点开一次一页 ─────────────────────────
{
  const s = await session("huge");
  for (let turn = 0; turn < 20; turn += 1) {
    if (turn) s.hear("接着");
    await s.start();
    for (let step = 0; step < 120; step += 1) s.run(`echo ${turn}-${step} ${"x".repeat(1800)}`);
    s.say("这一轮好了。");
    if (turn < 19) await s.end();
  }
  assert.ok(readFileSync(s.trace).length > 4_000_000);
  const first = await get("/tasks/huge/process");
  assert.ok(first.text.length < 8_000, `一打开就要 ${first.text.length} 字节`);
  const reply = JSON.parse(first.text) as Reply;
  s.run("echo last");
  await soon(async () => {
    const next = await get(`/tasks/huge/process?have=${encodeURIComponent(reply.cursor)}`);
    assert.ok(next.text.length < 600, `跑着的时候每次 ${next.text.length} 字节`);
    assert.equal((JSON.parse(next.text) as Reply).turns[0]!.lines.at(-1)!.text, "正在跑 echo last");
  });
  const page = await steps("huge", reply.turns[0]!.id, "fold");
  assert.deepEqual([page.total, page.rows.length], [120, 100]);
  assert.equal((await steps("huge", reply.turns[0]!.id, "fold", 100)).rows.length, 20);
  const last = await steps("huge", reply.turns[0]!.id, "fold", null);
  assert.deepEqual([last.from, last.rows.length, last.rows.at(-1)!.id], [20, 100, last.rev], "不说从哪儿起就是最后一页");
  assert.equal((await steps("huge", reply.turns[0]!.id, "fold", 99, 1)).rows.length, 1);
}

// ── 写了很久没换段、中间夹着几千步：算的时候别的请求照应，自己也不至于让手机等到超时 ─────────
// 不管那一段是怎么起头的，也不管正文里有没有别处的链接定义。
const winding = async (task: string, { count = 2400, head = "", piece = "这是一段还没换段的过程说明".repeat(8), tail = "" } = {}) => {
  const s = await session(task);
  await s.start();
  s.say(head);
  for (let index = 0; index < count; index += 1) {
    s.say(piece);
    s.run(`echo ${index}`);
  }
  if (tail) s.say(tail);
};
for (const [name, shape] of Object.entries({
  plain: {}, bold: { head: "**先说结论**，" }, quote: { head: "> " }, digit: { head: "2026 年" }, item: { head: "- " }, code: { head: "```\n", piece: "一行代码\n" },
  list: { piece: "- 一条\n" }, defined: { tail: "\n\n[手册]: https://example.com/manual\n" }, defining: { head: "```\n", piece: "[手册]: https://example.com/manual\n" },
})) {
  const task = `winding-${name}`;
  await winding(task, shape);
  let blocked = 0, last = performance.now();
  const beat = setInterval(() => { blocked = Math.max(blocked, performance.now() - last); last = performance.now(); }, 5);
  const begun = performance.now();
  const { turns } = await ask(task);
  const took = performance.now() - begun;
  clearInterval(beat);
  assert.equal(turns[0]!.lines.at(-1)!.id, "now", name);
  console.log(`2400 步（${name}）算了 ${Math.round(took)} 毫秒，主线程最多停 ${Math.round(blocked)} 毫秒`);
  assert.ok(blocked < 200, `主线程停了 ${Math.round(blocked)} 毫秒`);
  assert.ok(took < 8_000, `${name} 算了 ${Math.round(took)} 毫秒`);
}

// ── 一条任务算得慢，只让它自己等 ─────────────────────────────────────────
{
  await winding("slow", { count: 24_000 });
  // 先让两条线程都起来，后面比的就只是谁等谁。
  await Promise.all([ask("winding-plain"), ask("winding-bold")]);
  let done = false;
  const slow = ask("slow").then(() => { done = true; });
  const again = ask("slow");
  for (const task of ["many", "mixed", "settled"]) {
    await ask(task);
    assert.equal(done, false, `${task} 等了那条慢的`);
  }
  await Promise.all([slow, again]);
}

// ── 切点走近路问出来的，跟一处一处解析的一样 ───────────────────────────────
{
  const PIECES = ["字", "foo bar", "\n", "\n", "\n\n", "- ", "* ", "-", "1. ", "1", "2) ", "> ", "#", "# ", "```", "~~~", "  ", "    ", "\t", "|", "|a|b|", "\n|-|-|\n", "<div>", "</div>", "<!--", "-->", "===", "---", "***", "[a]", "[a]: b", "[a]: b", "[a]:", "\n[a]: /b\n", "[a]: b \"t", "\"", "(", "[^1]: 注", "`", "**", "\\", "\r\n", "\r", "- a\n", "1. a\n", "> a\n", "foo\n", "\n    code\n"];
  let state = 7;
  const roll = (count: number) => { state = (state * 1103515245 + 12345) & 0x7fffffff; return (state >> 8) % count; };
  for (let round = 0; round < 4_000; round += 1) {
    const some = Array.from({ length: 3 + roll(10) }, () => PIECES[roll(PIECES.length)]!);
    const ends: number[] = [];
    let text = "";
    for (let left = 2 + roll(40); left > 0; left -= 1) { text += some[roll(some.length)]; if (roll(2)) ends.push(text.length); }
    const cut = eventCuts(text, ends);
    let start = 0;
    for (const end of ends) {
      if (end === start) continue;
      const want = stableBlockBoundary(text.slice(start, end));
      assert.equal(cut(start, end), want, JSON.stringify(text.slice(start, end)));
      start += want;
    }
  }
}

assert.equal((await get("/tasks/none/process")).status, 404);
assert.equal((await get("/tasks/huge/process/steps?turn=x&line=y")).status, 404);
console.log("task process ✓");
process.exit(0);
