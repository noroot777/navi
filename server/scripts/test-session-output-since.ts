// 会话正文只发新长出来的那截（session-output-since.ts）：接上去必须和整份一模一样，
// 正文被改写过就从头发，不带 have 的老读法一个字都不变。
//
// 跑法：npm -w server run test:session-output-since
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { requireTmpDb, removeTmpStage } from "./tmp-db.js";

const stage = mkdtempSync(join(tmpdir(), "navi-output-since-"));
process.env.NAVI_DB ||= join(stage, "since.db");
process.env.NAVI_RUNS_DIR ||= join(stage, "runs");
requireTmpDb("test-session-output-since");

const { db, ensureSchema } = await import("../src/db/index.js");
const { sessions } = await import("../src/db/schema.js");
const { mountTaskSessionRoutes } = await import("../src/task-session-routes.js");
const { sessionTranscriptPath } = await import("../src/transcript.js");

await ensureSchema();
const taskId = "t-since", at = "2026-12-30T01:00:00.000Z";
await db.insert(sessions).values(["s-live", "s-lost"].map((id) => ({
  id, taskId, role: "main", agentType: "claude", executor: "claude@local",
  status: id === "s-live" ? "running" : "done", startedAt: at, endedAt: id === "s-live" ? null : at,
})) as never);

const api = new Hono();
mountTaskSessionRoutes(api);
const app = new Hono();
app.route("/api", api);
const get = (path: string) => app.fetch(new Request(`http://127.0.0.1:4317/api${path}`));

/** 手机那边手里的一份：每问一次接上新的。 */
const held = { bytes: Buffer.alloc(0), cursor: "" };
async function ask() {
  const res = await get(`/sessions/s-live/output?have=${encodeURIComponent(held.cursor)}`);
  assert.equal(res.status, 200);
  const { cursor, keep, text } = await res.json() as { cursor: string; keep: number; text: string };
  held.bytes = Buffer.concat([held.bytes.subarray(0, keep), Buffer.from(text)]);
  held.cursor = cursor;
  return { keep, text };
}

const file = sessionTranscriptPath(taskId, "s-live");
mkdirSync(join(process.env.NAVI_RUNS_DIR!, taskId), { recursive: true });
try {
  assert.deepEqual(await ask(), { keep: 0, text: "" }, "还没落第一笔：合法的空");
  assert.equal((await get("/sessions/s-lost/output?have=")).status, 500, "已收口却读不出来照样报出来");

  writeFileSync(file, "第一段 🙂\n第二段写到一");
  assert.deepEqual(await ask(), { keep: 0, text: "第一段 🙂\n第二段写到一" });

  appendFileSync(file, "半\n第三段\n");
  const more = await ask();
  assert.equal(more.text, "第二段写到一半\n第三段\n", "写了一半的那行重发，前面的不发");
  assert.equal(held.bytes.toString(), "第一段 🙂\n第二段写到一半\n第三段\n", "接起来就是整份");

  assert.deepEqual(await ask(), { keep: held.bytes.length, text: "" }, "没变就什么都不发");

  // 同样长、内容改过（删消息会就地抹掉那几段）：不能接在旧的后面。
  writeFileSync(file, "第一段 🙃\n第二段写到一半\n第三段\n第四段\n");
  assert.equal((await ask()).keep, 0, "开头改过就从头发");
  assert.equal(held.bytes.toString(), "第一段 🙃\n第二段写到一半\n第三段\n第四段\n");

  writeFileSync(file, "只剩一段\n");
  assert.equal((await ask()).keep, 0, "变短了也从头发");
  assert.equal(held.bytes.toString(), "只剩一段\n");

  for (const bad of ["x", "9", "-1.aaaaaaaaaaaaaaaa", "999999.aaaaaaaaaaaaaaaa"]) {
    held.cursor = bad;
    assert.equal((await ask()).keep, 0, `认不出来的 have（${bad}）从头发`);
  }

  const whole = await get("/sessions/s-live/output");
  assert.match(whole.headers.get("content-type") ?? "", /text\/plain/);
  assert.equal(await whole.text(), "只剩一段\n", "不带 have 的还是整份纯文本");
  console.log("会话正文增量读取验证通过");
} finally {
  await removeTmpStage(stage);
}
