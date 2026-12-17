// 窄栏 Bot 头像的「说完了还没看」（src/bot/botUnread.ts）：对话停回来、这一轮比已读记录新、又不是正在看的那个才亮。
// 跑：npm -w web run test:bot-unread
import assert from "node:assert/strict";
import { botReadMark, unreadBotIds } from "../src/bot/botUnread.ts";

const T1 = "2026-12-01T00:00:00.000Z";
const T2 = "2026-12-02T00:00:00.000Z";
const bot = (id, extra = {}) => ({
  id, taskId: `t-${id}`, conversationStatus: "done", conversationUpdatedAt: T1, conversationEndedAt: T1, ...extra,
});

// 一、还在干活没有已读那一条；停回来（完成、失败、被停下）都有，轮次取 updatedAt / endedAt 里晚的。
{
  assert.equal(botReadMark(bot("a", { conversationStatus: "running" })), null);
  assert.equal(botReadMark(bot("a", { conversationStatus: "queued" })), null);
  for (const status of ["done", "failed", "canceled"]) assert.ok(botReadMark(bot("a", { conversationStatus: status })));
  assert.equal(botReadMark(bot("a", { conversationUpdatedAt: T2, conversationEndedAt: T1 })).round, Date.parse(T2));
  assert.equal(botReadMark(bot("a", { conversationEndedAt: null })).round, Date.parse(T1));
}

// 二、没看过的亮；看过这一轮的不亮；之后又说完一轮又亮。
{
  const a = bot("a");
  assert.deepEqual([...unreadBotIds([a], {}, null)], ["a"]);
  const reads = { "t-a": botReadMark(a) };
  assert.deepEqual([...unreadBotIds([a], reads, null)], []);
  const next = bot("a", { conversationUpdatedAt: T2, conversationEndedAt: T2 });
  assert.deepEqual([...unreadBotIds([next], reads, null)], ["a"]);
}

// 三、正在看的那个不亮；在干活的不亮（头像上是绿点）。
{
  assert.deepEqual([...unreadBotIds([bot("a"), bot("b")], {}, "a")], ["b"]);
  assert.deepEqual([...unreadBotIds([bot("a", { conversationStatus: "running" })], {}, null)], []);
}

// 四、已读记录按任务 id 记（跟任务列表同一份），新旧只认 round：别的设备记下的更新一轮照样盖住。
{
  const a = bot("a");
  assert.deepEqual([...unreadBotIds([a], { "t-a": { event: "别处", round: Date.parse(T2) } }, null)], []);
  assert.deepEqual([...unreadBotIds([a], { a: { event: "按 Bot id 记的不算", round: Date.parse(T2) } }, null)], ["a"]);
}

console.log("✓ Bot 未读：停回来且这一轮没看过才亮，正在看 / 在干活的不亮");
