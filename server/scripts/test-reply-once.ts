// 同一把凭据的回复只收一次（reply-once.ts）：断在路上再发、原来那一条随后才到，不管当场送、排队、定时、等任务还是
// 斜杠命令，都只收一份，第二次交回同一个结果。
// 投递不真起智能体：排着的在任务跑着时不发，当场送的那几条由假执行器接。
// 跑：npm -w server run test:reply-once
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import type { RunHandle, RunOpts } from "../src/executors/types.js";
import { releaseTmpDb } from "./tmp-db.js";

const root = mkdtempSync(join(tmpdir(), "navi-reply-once-"));
process.env.NAVI_DB = join(root, "navi.db");
process.env.NAVI_RUNS_DIR = join(root, "runs");
process.env.NAVI_UPLOADS_DIR = join(root, "uploads");
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
delete process.env.NAVI_ALLOW_REAL_AGENT;
mkdirSync(join(root, "repo"));

const { db, dbClient, ensureSchema } = await import("../src/db/index.js");
const { projects, tasks, scheduledMessages } = await import("../src/db/schema.js");
const { replyToTask } = await import("../src/task-reply.js");
const { deleteTaskCompletely } = await import("../src/task-delete-routes.js");
const { isTurnClaimed } = await import("../src/runs.js");
const { ClaudeExecutor } = await import("../src/executors/claude.js");
await ensureSchema();

let runs = 0;
const fake = (opts: RunOpts): RunHandle => {
  runs += 1;
  return {
    sessionId: opts.sessionId ?? `fixture-${runs}`, commandLine: "reply once fixture",
    events: (async function* () { yield { kind: "text" as const, text: "好" }; yield { kind: "done" as const, exitStatus: 0 }; })(),
    kill() {},
  };
};
ClaudeExecutor.prototype.run = fake as never;
ClaudeExecutor.prototype.runSteerable = fake as never;

try {
  const at = "2026-12-31T00:00:00.000Z";
  await db.insert(projects).values({ id: "p", name: "p", repoPath: join(root, "repo"), createdAt: at } as never);
  await db.insert(tasks).values(["busy", "still", "pre", "done", "kept"].map((id) => ({
    id, projectId: "p", title: id, status: id === "done" ? "done" : "running", mode: "single", agentType: "claude",
    useWorktree: false, autoTitle: false, createdAt: at, updatedAt: at,
  })) as never);

  const api = new Hono();
  api.post("/tasks/:id/reply", (c) => replyToTask(c, c.req.param("id")));
  type Answer = { status: number; body: { error?: string; started?: boolean; scheduled?: boolean; command?: boolean; text?: string; message?: { id: string; status: string; attachments: string[] } } };
  const reply = async (task: string, body: Record<string, unknown>): Promise<Answer> => {
    const response = await api.request(`/tasks/${task}/reply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as Answer["body"] };
  };
  const rows = (task: string, key: string) => db.select().from(scheduledMessages).where(and(eq(scheduledMessages.taskId, task), eq(scheduledMessages.clientKey, key)));

  // ── 排着的三种：先后再来、几条叠着来，都是同一条 ─────────────────────────────
  for (const [name, extra] of [
    ["queued", {}], ["timed", { sendAt: "2099-01-01T00:00:00.000Z" }], ["after", { afterTaskId: "pre" }],
  ] as const) {
    const said = { text: "看看这张图", attachments: ["/x/图.png"], clientKey: `k-${name}`, ...extra };
    const answers = [await reply("busy", said), ...await Promise.all([reply("busy", said), reply("busy", said)])];
    assert.deepEqual(answers.map((one) => one.status), [202, 202, 202], name);
    assert.equal(new Set(answers.map((one) => one.body.message!.id)).size, 1, `${name}：交回的是同一条`);
    assert.deepEqual(answers[2]!.body.message!.attachments, ["/x/图.png"]);
    assert.equal((await rows("busy", said.clientKey)).length, 1, `${name}：只收了一份`);
    const together = { ...said, clientKey: `t-${name}` };
    const arrived = await Promise.all([1, 2, 3].map(() => reply("busy", together)));
    assert.equal(new Set(arrived.map((one) => one.body.message!.id)).size, 1, `${name}：一起到也只有一条`);
    assert.equal((await rows("busy", together.clientKey)).length, 1);
  }

  // ── 各认各的：换一把凭据、换一条任务都是另一句；没带凭据的照旧，说几遍收几遍 ────────
  assert.notEqual((await reply("busy", { text: "看看这张图", clientKey: "k-other" })).body.message!.id, (await rows("busy", "k-queued"))[0]!.id);
  assert.equal((await reply("still", { text: "看看这张图", attachments: ["/x/图.png"], clientKey: "k-queued" })).status, 202);
  assert.equal((await rows("still", "k-queued")).length, 1);
  await reply("still", { text: "嗯" });
  await reply("still", { text: "嗯" });
  assert.equal((await db.select().from(scheduledMessages).where(and(eq(scheduledMessages.taskId, "still"), eq(scheduledMessages.text, "嗯")))).length, 2);
  assert.equal((await reply("busy", { text: "换了一句", clientKey: "k-queued" })).status, 409, "同一把凭据换了话：不当成收过，也不混着收");

  // ── 没收下的不占凭据：改好了照样能再发 ───────────────────────────────────────
  await db.update(tasks).set({ archived: true }).where(eq(tasks.id, "still"));
  assert.equal((await reply("still", { text: "归档了", clientKey: "k-archived" })).status, 409);
  await db.update(tasks).set({ archived: false }).where(eq(tasks.id, "still"));
  assert.equal((await reply("still", { text: "归档了", clientKey: "k-archived" })).status, 202);
  assert.equal((await rows("still", "k-archived")).length, 1);

  // ── 收下以后的事不影响「收过」：取消了、归了档，再来的照样不收第二份，并且说得出它现在怎样 ──
  await db.update(scheduledMessages).set({ status: "canceled" }).where(and(eq(scheduledMessages.taskId, "busy"), eq(scheduledMessages.clientKey, "k-timed")));
  const canceled = await reply("busy", { text: "看看这张图", attachments: ["/x/图.png"], clientKey: "k-timed", sendAt: "2099-01-01T00:00:00.000Z" });
  assert.equal(canceled.body.message!.status, "canceled");
  await db.update(tasks).set({ archived: true }).where(eq(tasks.id, "still"));
  assert.equal((await reply("still", { text: "归档了", clientKey: "k-archived" })).body.scheduled, true);

  // ── 服务停在「收下了、答复没记下」：凭那句话自己的行认，跨得过重启、也不靠回执还在不在 ────
  const before = (await rows("busy", "k-queued"))[0]!.id;
  for (const lose of ["UPDATE request_receipts SET status = NULL, body = NULL WHERE request_id = ?", "DELETE FROM request_receipts WHERE request_id = ?"]) {
    await dbClient.execute({ sql: lose, args: ["reply:busy::k-queued"] });
    const again = await reply("busy", { text: "看看这张图", attachments: ["/x/图.png"], clientKey: "k-queued" });
    assert.equal(again.body.message!.id, before);
    assert.equal((await rows("busy", "k-queued")).length, 1);
  }
  // 收下之前就停了：行没落，这一次就是第一次。
  await dbClient.execute("UPDATE request_receipts SET status = NULL, body = NULL, request_id = 'reply:busy::k-lost', fingerprint = '' WHERE request_id = 'reply:busy::k-other'");
  const { createHash } = await import("node:crypto");
  const print = (text: string) => createHash("sha256").update(JSON.stringify([text, []])).digest("hex");
  await dbClient.execute({ sql: "UPDATE request_receipts SET fingerprint = ? WHERE request_id = 'reply:busy::k-lost'", args: [print("没收下")] });
  assert.equal((await reply("busy", { text: "没收下", clientKey: "k-lost" })).body.scheduled, true);
  assert.equal((await rows("busy", "k-lost")).length, 1);

  // ── 当场送的：一起来、送完再来，都只跑一轮 ────────────────────────────────────
  const now = { text: "接着做", attachments: ["/x/图.png"], clientKey: "k-now" };
  const started = await Promise.all([reply("done", now), reply("done", now)]);
  for (let i = 0; i < 500 && (runs === 0 || isTurnClaimed("done")); i += 1) await delay(10);
  assert.deepEqual([...started, await reply("done", now)].map((one) => [one.status, one.body.started]), [[202, true], [202, true], [202, true]]);
  await dbClient.execute("DELETE FROM request_receipts WHERE request_id = 'reply:done::k-now'");
  assert.equal((await reply("done", now)).body.started, true, "回执过期了，会话里那一句还认得");
  await delay(200);
  assert.equal(runs, 1);
  assert.equal((await rows("done", "k-now")).length, 1);

  // ── 斜杠命令没有行，凭回执：不执行第二遍；停在半路上的照实说不确定，不自己再执行 ─────────
  const command = { text: "/goal", clientKey: "k-command" };
  const first = await reply("done", command);
  assert.equal(first.body.command, true, JSON.stringify(first));
  assert.deepEqual(await reply("done", command), first);
  await dbClient.execute("UPDATE request_receipts SET status = NULL, body = NULL WHERE request_id = 'reply:done::k-command'");
  assert.equal((await reply("done", command)).status, 409);
  assert.equal((await reply("done", command)).body.command, true, "说过一回，人还要发就照发");

  // ── 过了回执的保留期：斜杠命令只有回执认得出，它不过期；普通的一句到期就收掉，靠自己的行 ──────
  const real = Date.now;
  Date.now = () => real() + 26 * 60 * 60_000;
  try { await reply("busy", { text: "两天后的一句", clientKey: "k-later" }); } finally { Date.now = real; }
  const left = async (task: string, key: string) => (await dbClient.execute({ sql: "SELECT 1 FROM request_receipts WHERE request_id = ?", args: [`reply:${task}::${key}`] })).rows.length;
  assert.deepEqual([await left("busy", "t-queued"), await left("done", "k-command")], [0, 1]);
  assert.deepEqual(await reply("done", command), first, "隔多久再来都不执行第二遍");
  const sent = (await rows("busy", "t-queued"))[0]!.id;
  assert.equal((await reply("busy", { text: "看看这张图", attachments: ["/x/图.png"], clientKey: "t-queued" })).body.message!.id, sent);
  await deleteTaskCompletely("done");
  assert.equal(await left("done", "k-command"), 0, "任务删了，它的回执一起删");

  console.log("PASS 同一把凭据的回复只收一次");
} finally {
  await releaseTmpDb();
  rmSync(root, { recursive: true, force: true });
}
