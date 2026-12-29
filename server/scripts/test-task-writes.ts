// 「任务往哪里写过东西」的记录（server/src/executors/tool-writes.ts、task-writes.ts）。认领智能体自己建的
// 工作区靠它（foreign-worktrees.ts）。
//
//   1. 执行器那一侧把写入位置报出来（claude 主会话与子智能体、codex 主线程与子线程），只报**写成了的**；
//   2. 记录端：相对路径按那一回合的目录展开、软链解开、同一路径去重，乱序到达只往外扩。
// 跑：npm -w server run test:task-writes
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "@navi/shared";
import { eq } from "drizzle-orm";
import { releaseTmpDb, requireTmpDb } from "./tmp-db.js";

const tmp = mkdtempSync(join(tmpdir(), "navi-task-writes-"));
process.env.NAVI_DB = join(tmp, "navi.db");
// 解开软链（macOS 的 /var 是 /private/var）：记录端存的是真实路径，断言按同一种写法比。
const stage = realpathSync(tmp);
process.env.NAVI_UPLOADS_DIR = join(stage, "uploads");
requireTmpDb("task-writes");

const writesOf = (events: AgentEvent[]) =>
  events.filter((event): event is Extract<AgentEvent, { kind: "writes" }> => event.kind === "writes");

try {
  // 先建表：claude 流解析会顺手起后台任务的记账，库得先就绪。
  const { db, ensureSchema } = await import("../src/db/index.js");
  await ensureSchema();
  const { claudeToolWrites, codexChangeWrites, codexCommandCwd } = await import("../src/executors/tool-writes.js");

  // ── 1a. 取法本身 ────────────────────────────────────────────────────────────
  assert.deepEqual(claudeToolWrites("Write", { file_path: "/w/a.py", content: "x".repeat(5000) }), { kind: "writes", paths: ["/w/a.py"] },
    "Write 的内容再长，目标路径也要原样取出来（展示用的 detail 截到 1500 字就拆不开了）");
  assert.deepEqual(claudeToolWrites("Edit", { file_path: "rel/b.md" })?.paths, ["rel/b.md"]);
  assert.deepEqual(claudeToolWrites("NotebookEdit", { notebook_path: "/w/n.ipynb" })?.paths, ["/w/n.ipynb"]);
  assert.equal(claudeToolWrites("Read", { file_path: "/w/a.py" }), null, "读文件不是写入");
  assert.equal(claudeToolWrites("Bash", { command: "echo > /w/x" }), null, "shell 命令写到哪不从命令文本里猜");
  assert.deepEqual(
    codexChangeWrites({ status: "completed", changes: [{ path: "/w/a.ts", kind: { type: "update", move_path: "/w/b.ts" } }, { path: "/w/c.ts", kind: { type: "add" } }] })?.paths,
    ["/w/a.ts", "/w/b.ts", "/w/c.ts"], "codex 改名的目标也算写过",
  );
  assert.deepEqual(codexChangeWrites({ status: "completed", path: "/w/old.ts" })?.paths, ["/w/old.ts"], "老版本单个 path 的形状照认");
  assert.equal(codexChangeWrites({ status: "completed", changes: [] }), null);
  for (const status of ["failed", "declined", "inProgress", undefined]) {
    assert.equal(codexChangeWrites({ status, changes: [{ path: "/w/a.ts" }] }), null, `没做成（${status}）的改文件不算写过`);
  }
  assert.deepEqual(codexCommandCwd({ status: "completed", command: "ls", cwd: "/w/sub" }), { kind: "writes", paths: ["/w/sub"], cwd: true });
  // 相对路径在执行器这一层就按这一趟起进程的目录展开；拿不到绝对目录才原样交给记录端。
  assert.deepEqual(claudeToolWrites("Write", { file_path: "out/a.html" }, "/run/new")?.paths, ["/run/new/out/a.html"]);
  assert.deepEqual(codexChangeWrites({ status: "completed", changes: [{ path: "out/b.md" }] }, "/run/new")?.paths, ["/run/new/out/b.md"]);
  assert.deepEqual(codexCommandCwd({ status: "completed", cwd: "sub" }, "/run/new")?.paths, ["/run/new/sub"]);
  assert.deepEqual(claudeToolWrites("Write", { file_path: "out/a.html" }, ".")?.paths, ["out/a.html"], "接管进程时的 \".\" 不算基准");
  assert.deepEqual(codexCommandCwd({ status: "failed", command: "false", cwd: "/w/sub" })?.paths, ["/w/sub"], "失败的命令也确实在那儿跑过");
  assert.equal(codexCommandCwd({ status: "declined", command: "rm", cwd: "/w/sub" }), null, "被拒绝的命令压根没跑");
  assert.equal(codexCommandCwd({ status: "completed", command: "ls" }), null, "协议没带工作目录就不记");

  // ── 1b. claude 流：主会话与子智能体的写入都报出来 ───────────────────────────
  const { parseClaudeStream } = await import("../src/executors/claude.js");
  const collectClaude = async (lines: unknown[]) => {
    const script = join(stage, `claude-${Math.random().toString(36).slice(2, 8)}.mjs`);
    writeFileSync(script, lines.map((line) => `process.stdout.write(${JSON.stringify(JSON.stringify(line) + "\n")});`).join("\n"));
    const child = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "pipe"] });
    child.stdin?.end();
    const events: AgentEvent[] = [];
    for await (const event of parseClaudeStream(child as never)) events.push(event);
    return events;
  };
  const claudeEvents = await collectClaude([
    { type: "system", subtype: "init", session_id: "cs1", cwd: stage },
    { type: "assistant", message: { model: "m", content: [
      { type: "tool_use", id: "t1", name: "Write", input: { file_path: "/w/main.py", content: "x".repeat(4000) } },
      { type: "tool_use", id: "t2", name: "Bash", input: { command: "ls" } },
      { type: "tool_use", id: "t4", name: "Edit", input: { file_path: "/w/elsewhere/nope.py", old_string: "a", new_string: "b" } },
    ] } },
    { type: "user", message: { content: [
      { type: "tool_result", tool_use_id: "t1", content: "ok" },
      { type: "tool_result", tool_use_id: "t2", content: "" },
      { type: "tool_result", tool_use_id: "t4", content: "String to replace not found", is_error: true },
    ] } },
    { type: "assistant", parent_tool_use_id: "agent1", message: { model: "m", content: [
      { type: "tool_use", id: "t3", name: "Edit", input: { file_path: "/w/child.py", old_string: "a", new_string: "b" } },
      { type: "tool_use", id: "t5", name: "Write", input: { file_path: "/w/child-failed.py", content: "x" } },
    ] } },
    { type: "user", parent_tool_use_id: "agent1", message: { content: [
      { type: "tool_result", tool_use_id: "t3", content: "ok" },
      { type: "tool_result", tool_use_id: "t5", content: "EACCES", is_error: true },
    ] } },
    // 等不到结果（被打断）的写调用也不算。
    { type: "assistant", message: { model: "m", content: [
      { type: "tool_use", id: "t6", name: "Write", input: { file_path: "/w/interrupted.py", content: "x" } },
    ] } },
    { type: "result", subtype: "success", session_id: "cs1", is_error: false, result: "" },
  ]);
  assert.deepEqual(writesOf(claudeEvents).map((event) => event.paths), [["/w/main.py"], ["/w/child.py"]],
    `主会话的 Write 和子智能体的 Edit 都要报出写入位置，报错的、没等到结果的不算：${JSON.stringify(writesOf(claudeEvents))}`);

  // ── 1c. codex app-server：主线程改文件、命令工作目录、子线程改文件 ──────────
  const { openCodexAppServer } = await import("../src/executors/codex-app-server.js");
  const app = openCodexAppServer({ bin: "fixture", args: [], cwd: stage, prompt: "fixture", startProcess: () => spawn(process.execPath, ["-e", `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
rl.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') send({ id: message.id, result: {} });
  if (message.method === 'thread/start') send({ id: message.id, result: { thread: { id: 'main' } } });
  if (message.method === 'thread/archive') send({ id: message.id, result: {} });
  if (message.method === 'turn/start') {
    send({ id: message.id, result: { turn: { id: 'turn' } } });
    const change = (threadId, id, path, status) => {
      const item = { type: 'fileChange', id, changes: [{ path, kind: { type: 'add' }, diff: '<p>' + id + '</p>' }] };
      send({ method: 'item/started', params: { threadId, item: { ...item, status: 'inProgress' } } });
      send({ method: 'item/completed', params: { threadId, item: { ...item, status } } });
    };
    change('main', 'f1', '/w/brief.html', 'completed');
    change('main', 'f3', '/w/rejected.md', 'failed');
    const command = { type: 'commandExecution', id: 'c1', command: 'ls', cwd: '/w/sub' };
    send({ method: 'item/started', params: { threadId: 'main', item: { ...command, status: 'inProgress' } } });
    send({ method: 'item/completed', params: { threadId: 'main', item: { ...command, status: 'completed', exitCode: 0 } } });
    for (const id of ['i1', 'i2']) {
      const image = { type: 'imageGeneration', id, status: 'completed', result: 'iVBORw0KGgo' + 'A'.repeat(200), savedPath: '/codex/' + id + '.png' };
      send({ method: 'item/completed', params: { threadId: 'main', item: image } });
    }
    change('child', 'f2', '/w/child.md', 'completed');
    change('child', 'f4', '/w/child-declined.md', 'declined');
    send({ method: 'turn/completed', params: { threadId: 'child', turn: { id: 'child-turn', status: 'completed' } } });
    send({ method: 'turn/completed', params: { threadId: 'main', turn: { id: 'turn', status: 'completed' } } });
  }
});
`], { stdio: ["pipe", "pipe", "pipe"] }) });
  const codexEvents: AgentEvent[] = [];
  for await (const event of app.events) codexEvents.push(event);
  assert.deepEqual(
    writesOf(codexEvents).map((event) => [event.paths, !!event.cwd]),
    [[["/w/brief.html"], false], [["/w/sub"], true], [["/w/child.md"], false]],
    `codex 主线程、子线程的改文件和命令工作目录都要报出来，只在做完时报、没做成的不算：${JSON.stringify(writesOf(codexEvents))}`,
  );
  const drawn = codexEvents.flatMap((event) => event.kind === "attachment" && event.generated ? [event] : []);
  assert.deepEqual(drawn.map(({ path, copy }) => [path, copy]), [
    [drawn[0]!.path, undefined], ["/codex/i1.png", drawn[0]!.path], ["/codex/i2.png", drawn[0]!.path],
  ], "生成的图：副本只报一次，每份原件都说得清自己的副本是哪个");

  // ── 2. 记录端 ───────────────────────────────────────────────────────────────
  const { projects, sessions, sessionTurns, tasks, taskWrites } = await import("../src/db/schema.js");
  const { recordTaskWrites, watchTaskWrites } = await import("../src/task-writes.js");
  const { bus } = await import("../src/bus.js");
  const before = join(stage, "before");
  const after = join(stage, "after");
  mkdirSync(before);
  mkdirSync(after);
  symlinkSync(after, join(stage, "alias"));
  const at = (minute: number) => new Date(Date.UTC(2026, 10, 4, 8, minute)).toISOString();
  await db.insert(projects).values({ id: "p", name: "p", repoPath: before, createdAt: at(0) });
  await db.insert(tasks).values({ id: "T", projectId: "p", title: "t", body: "-", mode: "single", status: "done", createdAt: at(0), updatedAt: at(0) });
  await db.insert(sessions).values({ id: "s", taskId: "T", role: "main", agentType: "claude", executor: "claude", cwd: before, startedAt: at(0) });
  const rows = () => db.select().from(taskWrites).where(eq(taskWrites.taskId, "T")).orderBy(taskWrites.path);
  const write = (path: string, minute: number) => recordTaskWrites("T", "s", { kind: "writes", paths: [path] }, at(minute));

  await write("a/build.py", 20);
  await write(join(before, "a/build.py"), 12);
  await write(join(before, "a/build.py"), 15);
  assert.deepEqual((await rows()).map(({ path, firstAt, lastAt }) => ({ path, firstAt, lastAt })),
    [{ path: join(before, "a/build.py"), firstAt: at(12), lastAt: at(20) }], "相对路径展开、同一路径一行、乱序到达两端只往外扩");

  // 同一条会话续聊换了工作目录：按眼下这一回合的目录展开。
  await db.insert(sessionTurns).values({ id: "t2", sessionId: "s", taskId: "T", cwd: after, startedAt: at(30) });
  await write("b.md", 31);
  await write(join(stage, "alias/b.md"), 32);
  assert.deepEqual((await rows()).map((row) => row.path), [join(after, "b.md"), join(before, "a/build.py")], "换了目录按新的算；从软链写进来的是同一个文件");

  // 总线上那条 writes 事件就是写入端的入口（几条执行链都把执行器事件原样广播）。
  watchTaskWrites();
  bus.publish({ type: "agent.event", taskId: "T", sessionId: "s", role: "main", event: { kind: "writes", paths: [join(after, "c.md")] } });
  for (let tries = 0; tries < 100 && (await rows()).length < 3; tries += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await rows()).length, 3, "总线上的 writes 事件要落进库里");

  console.log("task writes: ok");
} finally {
  await releaseTmpDb();
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(0);
