import "./isolated-data.js";
import assert from "node:assert/strict";
import { Writable } from "node:stream";
import type { ServerEvent } from "@navi/shared";
import { parseSessionOutput } from "@navi/shared/session-output";
import { bus } from "../src/bus.js";
import { recordUserConversationTurn } from "../src/conversation-turn.js";

let transcript = "";
const out = new Writable({
  write(chunk, _encoding, callback) {
    transcript += chunk.toString();
    callback();
  },
});
const events: ServerEvent[] = [];
const unsubscribe = bus.subscribe((event) => events.push(event));

try {
  recordUserConversationTurn({
    taskId: "task-live-turn",
    sessionId: "session-live-turn",
    role: "single",
    agentType: "codex",
    out,
    text: "【审查未通过】请读取 report.md",
    at: "2026-08-10T01:02:03.000Z",
    bySystem: true,
  });
  // 从待发送合进这一轮的几句各自的凭据（飞书单聊凭它认回复，im/bot-relay.ts）：落盘、读得回来，不随事件出门。
  recordUserConversationTurn({
    taskId: "task-live-turn",
    sessionId: "session-live-turn",
    role: "single",
    agentType: "codex",
    out,
    text: "第一句\n\n第二句",
    at: "2026-08-10T01:03:00.000Z",
    clientKey: "page-1",
    clientKeys: ["feishu:msg:om_1", "feishu:msg:om_2"],
  });
} finally {
  unsubscribe();
  out.end();
}

const [turn, merged] = parseSessionOutput(transcript);
assert.deepEqual(turn, {
  kind: "user",
  text: "【审查未通过】请读取 report.md",
  at: "2026-08-10T01:02:03.000Z",
  bySystem: true,
});
assert.deepEqual(events, [{
  type: "conversation.turn",
  taskId: "task-live-turn",
  sessionId: "session-live-turn",
  role: "single",
  agentType: "codex",
  text: "【审查未通过】请读取 report.md",
  at: "2026-08-10T01:02:03.000Z",
  bySystem: true,
}, {
  type: "conversation.turn",
  taskId: "task-live-turn",
  sessionId: "session-live-turn",
  role: "single",
  agentType: "codex",
  text: "第一句\n\n第二句",
  at: "2026-08-10T01:03:00.000Z",
  clientKey: "page-1",
}]);
assert.deepEqual(merged, {
  kind: "user",
  text: "第一句\n\n第二句",
  at: "2026-08-10T01:03:00.000Z",
  clientKey: "page-1",
  clientKeys: ["feishu:msg:om_1", "feishu:msg:om_2"],
});

console.log("conversation turn persistence/live parity passed");
