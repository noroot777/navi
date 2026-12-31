// 反复读的东西谁作数（lib/readSlot.ts、freshness.ts 的名单先后）。跑：cd mobile && npm run test:read-slot
// 2026-12-31 审查第 2 轮 R1：审查已经显示「未通过」，早发晚到的旧响应又把它改回「已通过」。钉住：只认发出的先后，
// 手上刚办成的盖过之前发出的读取，没读成不动手上那份。页面上的样子见 test-task-reads-ui.mjs。
import assert from "node:assert/strict";
import { ReadSlot } from "../src/lib/readSlot.ts";
import { buryRow, claimRow, issueTicket, mergeRows, nextEpoch, settleRow } from "../src/lib/freshness.ts";
import { snapshotToLogLines, spoken, unrecorded } from "../src/lib/log.ts";

{
  const slot = new ReadSlot();
  assert.deepEqual(slot.state, { value: undefined, error: null, tried: false, busy: false });
  const older = slot.begin(), newer = slot.begin();
  slot.land(newer, "未通过");
  assert.deepEqual(slot.state, { value: "未通过", error: null, tried: true, busy: false });
  const now = slot.state;
  slot.land(older, "已通过");
  assert.equal(slot.fail(older, new Error("晚到的错")), false, "不作数的失败不许弹出来");
  assert.equal(slot.state, now, "早发晚到的，成败都不动手上这份");

  const down = new Error("断了");
  const first = slot.begin(), second = slot.begin();
  assert.equal(slot.fail(second, down), true);
  assert.deepEqual([slot.state.value, slot.state.error], ["未通过", down], "没读成：手上那份留着，说一句");
  slot.land(first, "中间那次");
  assert.deepEqual([slot.state.value, slot.state.error], ["中间那次", down], "比手上的新就收；后面那次没读成照样说着");
  slot.land(slot.begin(), "又通了");
  assert.equal(slot.state.error, null);

  const before = slot.begin();
  slot.change((held) => `${held}，撤了一条`);
  slot.land(before, "还有那一条");
  assert.equal(slot.state.value, "又通了，撤了一条", "刚办成的，之前发出去的读取盖不掉");
  slot.fail(before, down);
  assert.equal(slot.state.error, null);
  slot.land(slot.begin(), "之后读的");
  assert.equal(slot.state.value, "之后读的");
}

// —— 名单和单条叠着来 ——
{
  const row = (id, n) => ({ id, n });
  const early = issueTicket(), list = issueTicket(), late = issueTicket();
  let tasks = mergeRows("tasks", [row("a", 1), row("b", 1)], [], list);
  assert.ok(!claimRow("tasks", "a", early), "单条早发晚到：名单已经更新了");
  assert.ok(claimRow("tasks", "a", late));
  tasks = [row("a", 2), row("b", 1)];
  const inFlight = issueTicket();
  settleRow("tasks", "a");
  settleRow("tasks", "c");
  buryRow("tasks", "b");
  tasks = mergeRows("tasks", [row("a", 0), row("b", 0), row("d", 0)], [row("a", 3), row("c", 3)], inFlight);
  assert.deepEqual(tasks, [row("c", 3), row("a", 3), row("d", 0)], "改过的、新建的留着，删掉的不回来");
  assert.equal(mergeRows("tasks", [], tasks, list), tasks, "整份过时：手上的不动");
  assert.ok(claimRow("groups", "a", inFlight), "各类各算各的");
  assert.deepEqual(mergeRows("tasks", [row("a", 4)], tasks, issueTicket()), [row("a", 4)]);
  const stale = issueTicket();
  nextEpoch();
  assert.ok(!claimRow("tasks", "z", stale), "上一台的");
  assert.equal(mergeRows("tasks", [row("z", 1)], tasks, stale), tasks);
}

// —— 先画上去的那几句 ——
{
  const user = (text, more = {}) => `\x1e${JSON.stringify({ t: "user", text, ...more })}`;
  const read = (...marks) => snapshotToLogLines(marks.join("\n"), "s");
  const echo = (key, after) => ({ key, after, line: { kind: "user", text: "接着做" } });
  const left = (echoes, saved) => unrecorded(echoes, saved).map((one) => one.key);
  const two = [echo("a", 1), echo("b", 2)];
  assert.equal(spoken(read(user("最早的"))), 1);
  assert.deepEqual(left(two, read(user("最早的"))), ["a", "b"]);
  assert.deepEqual(left(two, read(user("最早的"), user("接着做", { clientKey: "b" }))), ["a"], "按凭据认，不按先后");
  assert.deepEqual(left(two, read(user("最早的", { clientKey: "z" }), user("电脑上说的"), user("又一句"))), ["a", "b"], "别处说的不算");
  assert.deepEqual(left(two, read(user("并成一句", { clientKeys: ["a", "b"] }))), []);
  assert.deepEqual(left(two, read(user("最早的"), user("接着做"))), ["b"], "老电脑不记凭据：多一句收一句");
  assert.deepEqual(left(two, read(user("最早的"), user("接着做"), user("接着做"))), []);
}

console.log("PASS read slot: results count in the order they were asked for, confirmed changes outrank earlier reads, a failed read keeps what is held, lists and single rows settle row by row, and each just-sent line waits for its own record");
