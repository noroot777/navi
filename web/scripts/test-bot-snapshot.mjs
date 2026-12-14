// Bot 列表的快照合并（src/bot/botSnapshot.ts）：晚到的旧快照不许回滚比它新的实时事件和本页写入。
// 跑：npm -w web run test:bot-snapshot
import assert from "node:assert/strict";
import { createBotLedger, dropBot, mergeBotSnapshot, touchBot } from "../src/bot/botSnapshot.ts";

const bot = (id, extra = {}) => ({ id, name: id, taskId: `t-${id}`, conversationStatus: "done", ...extra });

// 一、请求出门之后对话开始干活（事件先到），出门前生成的 done 快照晚到：留 running。
{
  const ledger = createBotLedger();
  const startedAt = ledger.seq;
  touchBot(ledger, "a");
  const current = [bot("a", { conversationStatus: "running" }), bot("b")];
  const merged = mergeBotSnapshot(current, [bot("a"), bot("b", { name: "改过名" })], startedAt, ledger);
  assert.equal(merged.find((row) => row.id === "a").conversationStatus, "running", "事件比快照新，留本地");
  assert.equal(merged.find((row) => row.id === "b").name, "改过名", "没被本地改过的照快照");
}

// 二、事件在请求出门之前就到了：快照更新，照快照。
{
  const ledger = createBotLedger();
  touchBot(ledger, "a");
  const startedAt = ledger.seq;
  const merged = mergeBotSnapshot([bot("a", { conversationStatus: "running" })], [bot("a")], startedAt, ledger);
  assert.equal(merged[0].conversationStatus, "done");
}

// 三、请求出门之后本页建了一个：快照里还没有它，不能当它没了。
{
  const ledger = createBotLedger();
  const startedAt = ledger.seq;
  touchBot(ledger, "new");
  const merged = mergeBotSnapshot([bot("a"), bot("new")], [bot("a")], startedAt, ledger);
  assert.deepEqual(merged.map((row) => row.id), ["a", "new"]);
}

// 四、请求出门之前建的、快照里却没有：别处删了，照快照删掉。
{
  const ledger = createBotLedger();
  touchBot(ledger, "gone");
  const startedAt = ledger.seq;
  const merged = mergeBotSnapshot([bot("a"), bot("gone")], [bot("a")], startedAt, ledger);
  assert.deepEqual(merged.map((row) => row.id), ["a"]);
}

// 五、请求出门之后本页删了一个：旧快照里还有它，不许复活。
{
  const ledger = createBotLedger();
  const startedAt = ledger.seq;
  dropBot(ledger, "a");
  const merged = mergeBotSnapshot([bot("b")], [bot("a"), bot("b")], startedAt, ledger);
  assert.deepEqual(merged.map((row) => row.id), ["b"]);
}

console.log("✓ Bot 快照合并：旧快照不回滚事件、本页新建和删除");
