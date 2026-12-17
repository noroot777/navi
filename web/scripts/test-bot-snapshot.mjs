// Bot 列表的两条来源（src/bot/botSnapshot.ts）：资料与存在只认服务端快照、出门后 Bot 变过的快照整份作废；
// 对话状态按对话任务 id 单独记、按到达先后盖过快照带来的状态，Bot 没入列时也不丢。
// 跑：npm -w web run test:bot-snapshot
import assert from "node:assert/strict";
import {
  applySnapshot, createBotLedger, noteConversationStatus, noteEntityChange, snapshotIsCurrent, upsertRow, withConversationStatus,
} from "../src/bot/botSnapshot.ts";

const bot = (id, extra = {}) => ({ id, name: id, taskId: `t-${id}`, conversationStatus: "done", ...extra });
// 模拟 useBots 的一次读取：出门记序号，回来先看算不算数，算数就整份换上。
const read = (ledger, current, fetched, startedAt) =>
  snapshotIsCurrent(ledger, startedAt) ? applySnapshot(ledger, fetched, startedAt) : current;
const view = (rows, ledger) => withConversationStatus(rows, ledger);
const find = (bots, id) => bots.find((row) => row.id === id);

// 一、请求出门后对话开始干活（事件先到），快照里还是 done、但名字改过：名字照快照，状态留事件的。
{
  const ledger = createBotLedger();
  let rows = applySnapshot(ledger, [bot("a")], ledger.seq);
  const startedAt = ledger.seq;
  noteConversationStatus(ledger, "t-a", "running");
  rows = read(ledger, rows, [bot("a", { name: "改过名" })], startedAt);
  const a = find(view(rows, ledger), "a");
  assert.equal(a.name, "改过名", "状态事件不挡资料更新");
  assert.equal(a.conversationStatus, "running", "比快照晚到的状态事件盖过快照");
}

// 二、状态事件在请求出门前就到了：快照更新，照快照，事件随之清掉。
{
  const ledger = createBotLedger();
  let rows = applySnapshot(ledger, [bot("a")], ledger.seq);
  noteConversationStatus(ledger, "t-a", "running");
  const startedAt = ledger.seq;
  rows = read(ledger, rows, [bot("a")], startedAt);
  assert.equal(find(view(rows, ledger), "a").conversationStatus, "done");
  assert.equal(ledger.status.size, 0);
}

// 三、Bot 还没入列时它的对话就开始干活：事件留着，入列后用上。
{
  const ledger = createBotLedger();
  let rows = applySnapshot(ledger, [bot("a")], ledger.seq);
  const startedAt = ledger.seq;
  noteConversationStatus(ledger, "t-c", "running");
  rows = read(ledger, rows, [bot("a"), bot("c")], startedAt);
  assert.equal(find(view(rows, ledger), "c").conversationStatus, "running");
}

// 四、请求出门后别处改了 Bot（bots.changed）：这份快照整份作废，等下一趟。
{
  const ledger = createBotLedger();
  let rows = applySnapshot(ledger, [bot("a")], ledger.seq);
  const startedAt = ledger.seq;
  noteEntityChange(ledger);
  rows = read(ledger, rows, [bot("a", { name: "旧" })], startedAt);
  assert.equal(find(view(rows, ledger), "a").name, "a", "作废的快照不落");
  rows = read(ledger, rows, [bot("a", { name: "新" })], ledger.seq);
  assert.equal(find(view(rows, ledger), "a").name, "新", "下一趟照常落");
}

// 五、请求出门后本页建了一个：旧快照里没有它，不许当它没了；它带来的状态不被旧事件盖。
{
  const ledger = createBotLedger();
  let rows = applySnapshot(ledger, [bot("a")], ledger.seq);
  const startedAt = ledger.seq;
  noteConversationStatus(ledger, "t-new", "failed");
  rows = upsertRow(rows, bot("new", { conversationStatus: "running" }), noteEntityChange(ledger));
  rows = read(ledger, rows, [bot("a")], startedAt);
  assert.deepEqual(view(rows, ledger).map((row) => row.id), ["a", "new"]);
  assert.equal(find(view(rows, ledger), "new").conversationStatus, "running", "写入返回值比更早的事件新");
}

// 六、请求出门后本页删了一个：旧快照里还有它，不许复活；之后的新快照里没有它就没有。
{
  const ledger = createBotLedger();
  let rows = applySnapshot(ledger, [bot("a"), bot("b")], ledger.seq);
  const startedAt = ledger.seq;
  noteEntityChange(ledger);
  rows = rows.filter((row) => row.bot.id !== "a");
  rows = read(ledger, rows, [bot("a"), bot("b")], startedAt);
  assert.deepEqual(view(rows, ledger).map((row) => row.id), ["b"]);
  rows = read(ledger, rows, [bot("b")], ledger.seq);
  assert.deepEqual(view(rows, ledger).map((row) => row.id), ["b"]);
}

// 七、别处删了一个（快照出门前就删了）：照快照删掉。
{
  const ledger = createBotLedger();
  let rows = applySnapshot(ledger, [bot("a"), bot("gone")], ledger.seq);
  noteEntityChange(ledger);
  rows = read(ledger, rows, [bot("a")], ledger.seq);
  assert.deepEqual(view(rows, ledger).map((row) => row.id), ["a"]);
}

// 八、对话说完一轮：事件带来的 updatedAt / endedAt 跟着状态一起盖过快照（窄栏的「还没看」要比它们）。
//     没带时刻的老事件只换状态，时刻沿用快照里的。
{
  const ledger = createBotLedger();
  const base = { conversationUpdatedAt: "2026-12-01T00:00:00.000Z", conversationEndedAt: "2026-12-01T00:00:00.000Z" };
  let rows = applySnapshot(ledger, [bot("a", base), bot("b", base)], ledger.seq);
  noteConversationStatus(ledger, "t-a", "done", { updatedAt: "2026-12-02T00:00:00.000Z", endedAt: "2026-12-02T00:00:00.000Z" });
  noteConversationStatus(ledger, "t-b", "running");
  const a = find(view(rows, ledger), "a");
  assert.equal(a.conversationUpdatedAt, "2026-12-02T00:00:00.000Z", "状态没变、时刻往前走了也要盖");
  assert.equal(a.conversationEndedAt, "2026-12-02T00:00:00.000Z");
  const b = find(view(rows, ledger), "b");
  assert.equal(b.conversationStatus, "running");
  assert.equal(b.conversationUpdatedAt, base.conversationUpdatedAt, "没带时刻的事件不动时刻");
  noteConversationStatus(ledger, "t-b", "done", { updatedAt: "2026-12-03T00:00:00.000Z" });
  assert.equal(find(view(rows, ledger), "b").conversationEndedAt, base.conversationEndedAt, "事件没带 endedAt 就沿用快照的");
}

console.log("✓ Bot 数据：资料与存在照服务端、旧快照作废不回滚；对话状态单独记、未入列也不丢");
