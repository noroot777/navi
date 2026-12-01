// 侧栏「N 待办」标签背后那份全局缓存（task-memos/memoTodoStore.ts）。独立审查第 1 轮的两条：
//  · 整份拉取在飞时本页只写了**一条**（新建、勾、删）：快照里这个任务的其余待办照收，只换那一条；
//    只有「这个任务的备忘整份读到了」才拿本地整份顶替（第 2 条：曾把原来两条吞成「1 待办」）；
//  · 第一次整份拉取失败：退避着自己再拉，不靠第二次挂载（第 3 条：曾一直缺标签到整页刷新）。
import assert from "node:assert/strict";
import { mock } from "node:test";

mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });

const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const row = (taskId, memoId, text, createdAt) => ({ taskId, memoId, text, createdAt });
const memo = (taskId, id, body, todo, createdAt) => ({ id, taskId, body, attachments: [], todo, createdAt, updatedAt: createdAt });

/** 服务端此刻的那份；`hold` 不为空时下一发应答先压着，等测试放行。 */
const server = { rows: [], fails: 0, calls: 0, hold: null };
globalThis.fetch = async (path) => {
  assert.equal(path, "/api/memo-todos");
  server.calls += 1;
  if (server.fails > 0) {
    server.fails -= 1;
    return reply({ error: "upstream down" }, 503);
  }
  const body = server.rows; // 快照按请求那一刻算
  if (server.hold) {
    const gate = server.hold;
    server.hold = null;
    await gate;
  }
  return reply(body);
};

/** 走过 `ms`：假定时器一步 10 毫秒，每步之间让真的事件循环转几圈（应答、读正文、then 链）。 */
const settle = async (ms = 100) => {
  for (let left = ms; left > 0; left -= 10) {
    mock.timers.tick(Math.min(10, left));
    for (let spin = 0; spin < 4; spin += 1) await new Promise((resolve) => setImmediate(resolve));
  }
};

const store = await import("../src/task-memos/memoTodoStore.ts");
const idsOf = (taskId) => (store.getMemoTodos().get(taskId) ?? []).map((item) => item.memoId);
const stop = store.subscribeMemoTodos(() => {}); // 侧栏挂着

// ── 第一次失败：不停下，退避着自己再拉 ─────────────────────────────────────
server.rows = [
  row("t1", "a", "原来的第一条", "2026-12-01T00:00:01.000Z"),
  row("t1", "b", "原来的第二条", "2026-12-01T00:00:02.000Z"),
  row("t2", "c", "另一个任务的", "2026-12-01T00:00:03.000Z"),
  row("t3", "d", "要被勾掉的", "2026-12-01T00:00:04.000Z"),
];
server.fails = 1;
store.ensureMemoTodosLoaded();
await settle(50);
assert.equal(server.calls, 1);
assert.equal(store.getMemoTodos().size, 0, "失败了先不挂标签");

// 第二发（退避到点）的应答压住：拉取在飞时本页写了几笔。
let release;
server.hold = new Promise((resolve) => { release = resolve; });
await settle(2_100);
assert.equal(server.calls, 2, "失败之后到点自己再拉，不等第二次挂载");

// ① 只写了一条：t1 上新记了一条待办（t1 的备忘列表本页从没读到过）。
store.noteMemoTodo(memo("t1", "n", "加载期间新写的", "open", "2026-12-01T00:00:05.000Z"));
// ② t2 的备忘整份读到了，里面那条已经勾掉了：t2 以本地为准。
store.replaceTaskTodos("t2", [memo("t2", "c", "另一个任务的", "done", "2026-12-01T00:00:03.000Z")]);
// ③ t3 那条勾掉了（只写了一条）。
store.noteMemoTodo(memo("t3", "d", "要被勾掉的", "done", "2026-12-01T00:00:04.000Z"));

release();
await settle(50);
assert.deepEqual(idsOf("t1"), ["a", "b", "n"], "只写了一条不等于本地有全部：快照里原来那两条要留下");
assert.deepEqual(idsOf("t2"), [], "整份读到了的任务以本地为准，快照里那条不许补回来");
assert.deepEqual(idsOf("t3"), [], "单条勾掉的那一条不许被快照补回来");

// 读到之后不再自己拉（失败计数清零、没有挂着的重试）。
await settle(70_000);
assert.equal(server.calls, 2, "读到了就不再重拉");

// 读到之后的写照常当场生效。
store.dropMemoTodo("t1", "a");
assert.deepEqual(idsOf("t1"), ["b", "n"]);

stop();
mock.timers.reset();
console.log("✓ memo todo store");
