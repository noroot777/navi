// 窄栏 Bot 头像的「说完了还没看」（src/bot/botUnread.ts）：只拿服务端给的「最后一次说完的时刻」跟已读记录比。
// 「看过了」记的是正文自己摆到的那一轮（src/lib/transcriptWatermark.ts），跟回合账同一把尺子。
// 跑：npm -w web run test:bot-unread
import assert from "node:assert/strict";
import { botReadMark, seenThroughMark, unreadBotIds } from "../src/bot/botUnread.ts";
import { transcriptWatermark } from "../src/lib/transcriptWatermark.ts";

const T1 = "2026-12-01T00:00:00.000Z";
const T2 = "2026-12-02T00:00:00.000Z";
const bot = (id, lastReplyAt = T1) => ({ id, taskId: `t-${id}`, lastReplyAt });

// 一、还没说过话（新建的空 Bot）没有已读那一条，也就不会亮；说过话的轮次就是说完那一刻。
{
  assert.equal(botReadMark(bot("a", null)), null);
  assert.deepEqual([...unreadBotIds([bot("a", null)], {})], []);
  assert.equal(botReadMark(bot("a")).round, Date.parse(T1));
}

// 二、没看过的亮；看过这一轮的不亮；之后又说完一轮又亮。
{
  const a = bot("a");
  assert.deepEqual([...unreadBotIds([a], {})], ["a"]);
  const reads = { "t-a": botReadMark(a) };
  assert.deepEqual([...unreadBotIds([a], reads)], []);
  assert.deepEqual([...unreadBotIds([bot("a", T2)], reads)], ["a"]);
}

// 三、亮不亮只看已读记录：选中了谁不参与（选中了但没摆出来时该亮着），没被记下就一直亮。
{
  assert.deepEqual([...unreadBotIds([bot("a"), bot("b")], { "t-a": botReadMark(bot("a")) })], ["b"]);
}

// 四、已读记录按对话任务 id 记（跟任务列表同一份），新旧只认 round：别的设备记下的更新一轮照样盖住。
{
  const a = bot("a");
  assert.deepEqual([...unreadBotIds([a], { "t-a": { event: "别处", round: Date.parse(T2) } })], []);
  assert.deepEqual([...unreadBotIds([a], { a: { event: "按 Bot id 记的不算", round: Date.parse(T2) } })], ["a"]);
}

// 五、正文水位：会话快照里最后收口的回合；还开着的、没有 turnEnds 的（老服务端）不算。
{
  const T3 = "2026-12-03T00:00:00.000Z";
  assert.equal(transcriptWatermark([]), null);
  assert.equal(transcriptWatermark([{}, { turnEnds: { a: null } }]), null, "没收口的回合不算摆出来了");
  assert.equal(transcriptWatermark([{ turnEnds: { a: T1, b: null } }, { turnEnds: { c: T3, d: T2 } }]), T3, "跨会话取最晚的那一轮");
  assert.equal(seenThroughMark(null), null, "正文没读全（水位 null）什么都不记");
}

// 六、列表先到、正文还停在旧版：记下的是正文那一轮，盖不住新回复，点照亮；正文追上来才灭。
{
  const before = { "t-a": seenThroughMark(transcriptWatermark([{ turnEnds: { a: T1 } }])) };
  const replied = bot("a", T2);
  assert.deepEqual([...unreadBotIds([replied], before)], ["a"], "旧正文记下的已读盖不住新回复");
  const caughtUp = { "t-a": seenThroughMark(transcriptWatermark([{ turnEnds: { a: T1, b: T2 } }])) };
  assert.deepEqual([...unreadBotIds([replied], caughtUp)], [], "正文摆到了那一轮才算看过");
  assert.equal(seenThroughMark(T2).round, botReadMark(replied).round, "两边是同一个时刻，等号就算盖住");
}

console.log("✓ Bot 未读：按说完的时刻比已读记录，已读记的是正文摆到的那一轮");
