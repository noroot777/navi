// 侧聊崩溃恢复回归，两个场景都用两个真实 Node 进程共享同一个 SQLite——单进程测试盖不住：
// reply() 闭包里的降级附注（消息太长、本轮没带主会话快照原文）在同进程内总能靠 preserveNotice 补写。
// ① running 消息在附注落列之后、执行器还在跑时被 SIGKILL，新进程 recover() 必须把附注拼回「服务重启」文案。
// ② stop() 先落了不带附注的停止正文，notice UPDATE 提交后进程立即崩溃（preserveNotice 没来得及跑）。
//    recover() 不碰 stopped 行，可见性只能靠那条 UPDATE 本身原子补正文——断言停止正文里附注恰好出现一次。
import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { IS_WINDOWS } from "../src/platform.js";

const script = fileURLToPath(import.meta.url);
// 附注是 context.ts prepare 的固定文案；下面的小预算让任何一条消息都触发「历史给消息让路」。
const marker = "本轮没有带上主会话快照原文";
const degradePolicy = { inputTokens: 600, backgroundTokens: 500, recentTokens: 100, summaryTokens: 300, batchTokens: 500 };
const member = { id: "codex", name: "codex", agentType: "codex" as const, executorId: null, model: null, reasoningEffort: null };

async function seedEnvironment(stage: string) {
  process.env.NAVI_DB = join(stage, "test.db");
  process.env.NAVI_RUNS_DIR = join(stage, "runs");
  const { db, ensureSchema } = await import("../src/db/index.js");
  const { projects, tasks, chatRooms, chatMessages } = await import("../src/db/schema.js");
  const { setInstanceMode } = await import("../src/auth/mode.js");
  const { ChatService } = await import("../src/chat/service.js");
  await ensureSchema();
  await setInstanceMode("single", stage);
  const createdAt = new Date().toISOString();
  await db.insert(projects).values({ id: "project", name: "崩溃恢复", repoPath: join(stage, "project"), createdAt });
  await db.insert(tasks).values({ id: "parent", projectId: "project", title: "主任务", body: "", mode: "single", createdAt, updatedAt: createdAt });
  const room = { id: "room", projectId: "project", parentTaskId: "parent", name: "侧聊", members: JSON.stringify([member]), ownerUserId: null, createdAt };
  await db.insert(chatRooms).values(room);
  return { db, chatMessages, ChatService, room };
}

// 自杀时点没触发时（回复走到了终态），打标记再挂住，让父进程跨平台识别假死
// （spawnSync 超时在 Windows 上同样回 status=1，光看退出码分不出「硬杀」和「超时」）。
async function reportSurvival(db: Awaited<ReturnType<typeof seedEnvironment>>["db"], chatMessages: Awaited<ReturnType<typeof seedEnvironment>>["chatMessages"], settled: (row: { status: string | null; body: string | null }) => boolean) {
  const { setTimeout: sleep } = await import("node:timers/promises");
  for (let tries = 0; tries < 500; tries++) {
    const row = (await db.select().from(chatMessages)).find((message) => message.role === "agent");
    if (row && settled({ status: row.status, body: row.body })) break;
    await sleep(10);
  }
  console.error("SEED-DID-NOT-DIE");
  await new Promise(() => {});
}

if (process.argv[2] === "seed") {
  // 场景 ① 子进程：附注落列之后、执行器跑到一半时自杀（SIGKILL 不给任何清理机会）。
  const { db, chatMessages, ChatService, room } = await seedEnvironment(process.env.CHAT_RECOVERY_STAGE!);
  const service = new ChatService(async (_member, _owner, _prompt, _signal, _project, options) => {
    if (options.purpose === "side") process.kill(process.pid, "SIGKILL");
    return { text: '{"reply":"不该走到这里","forward":null}' };
  }, degradePolicy);
  await service.send(room, "分析一下", "crash-message", "tester");
  await reportSurvival(db, chatMessages, (row) => !["queued", "running"].includes(row.status ?? ""));
}

if (process.argv[2] === "seed-stop") {
  // 场景 ② 子进程：拦下「notice 落列」那条 UPDATE——执行它之前先 stop()（停止正文落库、notice 列还是 NULL），
  // 在它提交成功的同一时点 SIGKILL——preserveNotice 永远没机会跑。
  const { db, chatMessages, ChatService, room } = await seedEnvironment(process.env.CHAT_RECOVERY_STAGE!);
  let service: InstanceType<typeof ChatService> | undefined;
  const originalUpdate = db.update.bind(db);
  (db as { update: unknown }).update = (table: Parameters<typeof originalUpdate>[0]) => {
    const builder = originalUpdate(table);
    const originalSet = builder.set.bind(builder);
    (builder as { set: unknown }).set = (values: Record<string, unknown>) => {
      const afterSet = originalSet(values as Parameters<typeof originalSet>[0]);
      if (!("notice" in values)) return afterSet;
      const originalWhere = afterSet.where.bind(afterSet);
      (afterSet as { where: unknown }).where = (condition: Parameters<typeof originalWhere>[0]) => {
        const query = originalWhere(condition);
        const originalThen = query.then.bind(query);
        (query as { then: unknown }).then = (_onFulfilled: unknown, onRejected: (reason: unknown) => void) =>
          service!.stop(room.id).then(() => originalThen(() => { process.kill(process.pid, "SIGKILL"); }, onRejected));
        return query;
      };
      return afterSet;
    };
    return builder;
  };
  service = new ChatService(async () => ({ text: '{"reply":"停止后才返回。","forward":null}' }), degradePolicy);
  await service.send(room, "咨询", "stop-crash-message", "tester");
  await reportSurvival(db, chatMessages, (row) => (row.body ?? "").includes(marker));
}

if (process.argv[2] === "check-stop") {
  // 场景 ② 校验进程：全新进程跑真实 recover()（它只处理 queued/running，不该碰这行），
  // 停止正文必须已带附注——证明可见性来自崩溃前那条原子 UPDATE，而非任何存活闭包。
  const stage = process.env.CHAT_RECOVERY_STAGE!;
  process.env.NAVI_DB = join(stage, "test.db");
  process.env.NAVI_RUNS_DIR = join(stage, "runs");
  const { db, ensureSchema, dbClient } = await import("../src/db/index.js");
  const { chatMessages } = await import("../src/db/schema.js");
  const { ChatService } = await import("../src/chat/service.js");
  await ensureSchema();
  const service = new ChatService(async () => { throw new Error("恢复不应触发 invoke"); });
  await service.recover();
  const row = (await db.select().from(chatMessages)).find((message) => message.role === "agent");
  assert.ok(row, "崩溃前的 agent 消息应已持久化");
  assert.equal(row!.status, "stopped");
  assert.match(row!.body, /你已停止侧聊回复/);
  assert.equal(row!.body.split(marker).length, 2, `停止正文必须恰好带一次崩溃前已落列的附注：\n${row!.body}`);
  assert.ok(row!.notice?.includes(marker), "notice 持久列应在崩溃前已提交");
  dbClient.close();
  console.log("CHECK-STOP-OK");
  process.exit(0);
}

// 「确实被硬杀」的证据两个平台不一样（同型断言见 test-scheduled-messages.ts，曾在
// Windows 真机固定失败）：POSIX 下父进程拿到 signal='SIGKILL'；Windows 没有信号，
// process.kill 落到 TerminateProcess，回来的是 status=1 / signal=null。
function assertHardKilled(result: SpawnSyncReturns<string>, when: string) {
  assert.ok(!result.error, `seed 子进程没起来：${result.error?.message ?? ""}`);
  assert.ok(!(result.stderr ?? "").includes("SEED-DID-NOT-DIE"), `${when}的自杀未触发，seed 走到了回复终态：\n${result.stderr}`);
  if (IS_WINDOWS) {
    assert.equal(result.status, 1, `seed 进程应死于${when}的硬杀：status=${result.status}\nstderr: ${result.stderr}`);
  } else {
    assert.equal(result.signal, "SIGKILL", `seed 进程应死于${when}的自 SIGKILL：status=${result.status} signal=${result.signal}\nstderr: ${result.stderr}`);
  }
}

// —— 场景 ②：stop 终态在先、notice 落列在后的崩溃（子进程种下 + 子进程校验，互不共享连接）——
const stopStage = mkdtempSync(join(tmpdir(), "navi-side-chat-stop-crash-"));
mkdirSync(join(stopStage, "project"), { recursive: true });
try {
  const stopEnv = { ...process.env, CHAT_RECOVERY_STAGE: stopStage };
  assertHardKilled(spawnSync(process.execPath, ["--import", "tsx/esm", script, "seed-stop"], { env: stopEnv, timeout: 60000, encoding: "utf8" }), "notice 落列时点");
  const check = spawnSync(process.execPath, ["--import", "tsx/esm", script, "check-stop"], { env: stopEnv, timeout: 60000, encoding: "utf8" });
  assert.equal(check.status, 0, `stopped 行的附注可见性校验失败：\nstdout: ${check.stdout}\nstderr: ${check.stderr}`);
  assert.ok((check.stdout ?? "").includes("CHECK-STOP-OK"));
  console.log("side chat recovery: stop 终态在先时，notice 落列的同一条 UPDATE 原子补回正文，崩溃后仍可见且不重复");
} finally {
  rmSync(stopStage, { recursive: true, force: true });
}

// —— 场景 ①：running 消息在执行器跑到一半时崩溃，新进程 recover() 拼回附注 ——
const stage = mkdtempSync(join(tmpdir(), "navi-side-chat-recovery-"));
process.env.NAVI_DB = join(stage, "test.db");
process.env.NAVI_RUNS_DIR = join(stage, "runs");
process.env.CHAT_RECOVERY_STAGE = stage;
mkdirSync(join(stage, "project"), { recursive: true });
assertHardKilled(spawnSync(process.execPath, ["--import", "tsx/esm", script, "seed"], { env: process.env, timeout: 60000, encoding: "utf8" }), "执行器运行时点");

const { db, ensureSchema, dbClient } = await import("../src/db/index.js");
const { chatMessages } = await import("../src/db/schema.js");
const { ChatService } = await import("../src/chat/service.js");
try {
  await ensureSchema();
  const service = new ChatService(async () => { throw new Error("恢复不应触发 invoke"); });
  await service.recover();
  const row = (await db.select().from(chatMessages)).find((message) => message.role === "agent");
  assert.ok(row, "崩溃前的 agent 消息应已持久化");
  assert.equal(row!.status, "stopped");
  assert.match(row!.body, /服务重启，回复已中断/);
  assert.equal(row!.body.split(marker).length, 2, `重启恢复后附注必须恰好一次出现在正文里：\n${row!.body}`);
  assert.ok(row!.notice?.includes(marker), "notice 持久列应在执行器启动前即落库");
  console.log("side chat recovery: 崩溃后新进程 recover() 从持久列拼回降级附注；服务重启文案齐全");
} finally {
  dbClient.close();
  rmSync(stage, { recursive: true, force: true });
}
