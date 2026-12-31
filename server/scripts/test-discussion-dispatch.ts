// 讨论走**真的派发链**（continueWhenIdle → orchestrator → 单飞回合 → 结算推进）时，每一段到底交给了谁、
// 带了什么。test-discussion.ts 一直占着回合、直接调结算，看得见规则，看不见这一条链上实际起跑的是谁。
//
// 只把外部 CLI 换成确定性的假事件流（通用 CLI 和 Codex），别的全是真的。
//   · 执行器换人不影响讨论，哪怕同模型也分开会话；
//   · 发起时附的文件，各方第一段都收到了（不只是第一个开口的人）；
//   · 讨论前截下相同背景，第二轮起提供本场已提交的发言；
//   · 材料写不进盘时当场收掉，不一直占着任务；恢复后能再开一场；
//   · 发起时读不到的旧记录，状态接口里有（页面三处照它写），不只是时间线里一句话；
//   · 交卷认的是这一回合的身份（令牌 + 实际起跑的那一位），不按会话表里谁的时间最大认人：另一位的旧会话
//     时间领先（接力过来、校过时）也不会把正常发言拒掉。
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { releaseTmpDb } from "./tmp-db.js";

const root = mkdtempSync(join(tmpdir(), "navi-discussion-dispatch-"));
process.env.NAVI_DB = join(root, "ash.db");
process.env.NAVI_RUNS_DIR = join(root, "runs");

let failure: unknown = null;
try {
  const { ensureSchema, db } = await import("../src/db/index.js");
  const { agents, llmProviders, projects, sessions, sessionTurns, tasks } = await import("../src/db/schema.js");
  const { createTasks } = await import("../src/task-store.js");
  const { discussionHolds, discussionViews, startDiscussion, submitDiscussionStatement } = await import("../src/discussion.js");
  // 先经执行器注册表进来：直接先载 generic.ts 会撞上 catalog 的循环引用。
  await import("../src/executors/index.js");
  const { GenericCliExecutor } = await import("../src/executors/generic.js");

  const { CodexExecutor } = await import("../src/executors/codex.js");
  type Call = { sessionId: string; model?: string; taskId: string; agent: string; prompt: string; seq: number | null };
  const calls: Call[] = [];
  const failNext = new Set<string>();
  /** 说完这一段就把这场讨论的目录改成只读：下一段的材料写不进去，模拟磁盘满 / 没权限。 */
  const jamAfter = new Map<string, number>();
  const discussionDir = (taskId: string, discussionId: string) => join(root, "runs", taskId, "discussions", discussionId);
  // 起跑的每一回合都记下来：谁、拿到的整段话、是讨论的第几段（普通回复为 null）。讨论中就照常交一段卷。
  const fakeRun = function (this: { type: string; model?: string }, options: Parameters<InstanceType<typeof GenericCliExecutor>["run"]>[0]) {
    const agent = this.type;
    const taskId = options.env?.NAVI_TASK_ID ?? "";
    const sessionId = options.sessionId ?? `fake-${agent}-${taskId}-${calls.length}`;
    const call: Call = { taskId, agent, prompt: options.prompt, seq: null, sessionId, model: this.model };
    calls.push(call);
    return {
      sessionId,
      commandLine: "fake discussion adapter",
      kill() {},
      events: (async function* () {
        const discussion = (await discussionViews(taskId)).at(-1);
        if (discussion?.status === "running") {
          call.seq = discussion.turns.at(-1)!.seq;
          // 第一段说着的时候，用户把这条任务的执行器改成了 qwen。
          if (taskId === "t-switch" && call.seq === 1) await db.update(tasks).set({ agentType: "qwen" }).where(eq(tasks.id, taskId));
          if (jamAfter.get(taskId) === call.seq) {
            mkdirSync(discussionDir(taskId, discussion.id), { recursive: true });
            chmodSync(discussionDir(taskId, discussion.id), 0o555);
          }
          // 跟真 MCP 一样带上起跑时交给它的回合令牌。
          await submitDiscussionStatement(taskId, { summary: `${agent} 的看法`, statement: `${agent} 第 ${call.seq} 段：这么做，理由如下。` },
            { turnToken: options.env?.NAVI_TURN_TOKEN ?? null });
          yield { kind: "text" as const, text: "交卷了。" };
        } else {
          yield { kind: "text" as const, text: "已收到讨论结果。" };
        }
        yield { kind: "done" as const, exitStatus: failNext.delete(taskId) ? 1 : 0 };
      })(),
    } as ReturnType<InstanceType<typeof GenericCliExecutor>["run"]>;
  };

  GenericCliExecutor.prototype.run = fakeRun;
  CodexExecutor.prototype.runSteerable = fakeRun;
  CodexExecutor.prototype.run = fakeRun;
  CodexExecutor.prototype.prepareResume = async () => {};

  await ensureSchema();
  const { isTurnClaimed } = await import("../src/runs.js");
  async function waitForIdle(id: string) {
    const deadline = Date.now() + 5000;
    while (isTurnClaimed(id) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(isTurnClaimed(id), false, `${id} 没有释放回合`);
  }
  const at = new Date().toISOString();
  await db.insert(projects).values({ id: "p", name: "discussion-dispatch", repoPath: root, createdAt: at });
  const attachment = join(root, "原始材料.txt");
  writeFileSync(attachment, "两份独立看法都要考虑这份材料");

  /** 一条跑过的普通任务（主执行器 gemini），之前那份对话里有用户后来补的约束。 */
  async function seedTask(id: string) {
    await createTasks([{
      id, projectId: "p", title: id, body: "定一个方案", mode: "single", status: "done", stage: "verified",
      agentType: "gemini", autoTitle: false, workflowMode: "free", useWorktree: false, createdAt: at, updatedAt: at,
    }]);
    await db.insert(sessions).values({ id: `${id}-gemini`, taskId: id, role: "single", agentType: "gemini", executor: "gemini",
      startedAt: at, turnStartedAt: at, endedAt: at, cwd: root });
    mkdirSync(join(root, "runs", id), { recursive: true });
    writeFileSync(join(root, "runs", id, `${id}-gemini.md`), "用户补充：别动数据库结构\n");
  }
  async function runThrough(id: string, guests: (string | { agentType: string; executorId: string; model?: string })[], rounds = 1, expected: "finished" | "failed" = "finished") {
    await startDiscussion(id, { topic: "按哪条路做", attachments: [attachment], rounds, guests: guests.map((item) => typeof item === "string" ? { agentType: item } : item) },
      { holdTurn: true });
    const deadline = Date.now() + 30_000;
    let discussion = (await discussionViews(id)).at(-1)!;
    while (["running", "synthesizing"].includes(discussion.status) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      discussion = (await discussionViews(id)).at(-1)!;
    }
    assert.equal(discussion.status, expected, `${id}：这一场收成 ${expected}（${discussion.note ?? ""}）`);
    await waitForIdle(id);
    return { discussion, mine: calls.filter((call) => call.taskId === id) };
  }

  // 有前置的待办先讨论：不请求开工、不锁前置，也不执行挂起的迁移或拿走主会话的提示。
  const { assertPrerequisiteEdges, hasLaunched, insertPrerequisiteEdges, launchRecord, removePrerequisiteEdge } =
    await import("../src/prerequisite-store.js");
  const { sideChatHistory } = await import("../src/chat/side-routes.js");
  const { userMessageContext } = await import("../src/user-messages.js");
  const { SINGLE_ACTOR } = await import("../src/auth/context.js");
  const { continueTask } = await import("../src/orchestrator.js");
  const rowFor = async (id: string) => (await db.select().from(tasks).where(eq(tasks.id, id)))[0]!;
  const move = JSON.stringify({ base: "main", requestedAt: at });
  const note = "已迁至独立工作区，仅通知执行者";
  await createTasks(["t-before", "t-dep"].map(id => ({
    id, projectId: "p", title: id, body: "尚未开始", mode: "single", status: "backlog",
    agentType: "gemini", workflowMode: "free", useWorktree: false, createdAt: at, updatedAt: at,
  })));
  const edge = { taskId: "t-dep", prerequisiteId: "t-before" };
  await assertPrerequisiteEdges([edge]);
  await insertPrerequisiteEdges([edge]);
  await db.update(tasks).set({ worktreeMoveRequest: move, workspaceNote: note }).where(eq(tasks.id, edge.taskId));
  const waiting = await runThrough(edge.taskId, ["opencode", "gemini"], 2);
  assert.deepEqual(waiting.mine.map(call => call.seq), [1, 2, 3, 4]);
  assert.ok(waiting.mine.every(call => !call.prompt.includes(note)));
  const waitingRow = await rowFor(edge.taskId);
  assert.equal(waitingRow.status, "backlog");
  assert.equal(waitingRow.worktreeMoveRequest, move);
  assert.equal(waitingRow.workspaceNote, note);
  assert.equal(await launchRecord(edge.taskId), null);
  assert.equal(await hasLaunched(edge.taskId, waitingRow.status), false);
  assert.equal(await removePrerequisiteEdge(edge.taskId, edge.prerequisiteId), true);
  await assertPrerequisiteEdges([edge]);
  await insertPrerequisiteEdges([edge]);
  const initialContext = () => userMessageContext(SINGLE_ACTOR, { taskId: edge.taskId, sessionId: null, index: null });
  assert.deepEqual(await initialContext(), { before: null, after: null });
  assert.equal((await sideChatHistory(waitingRow)).length, 1, "只有任务原文，没有讨论内部提示和交卷记录");
  assert.equal(await continueTask(edge.taskId, "开始执行"), false, "正常执行仍要等前置");
  assert.ok((await launchRecord(edge.taskId))?.requestedAt);

  // 讨论过的失败任务：通知仍取执行者的失败现场。下一次执行能收到迁移提示和讨论结果。
  const { appendSessionTrace } = await import("../src/transcript.js");
  const { extrasFor } = await import("../src/im/extras.js");
  const { viewOf } = await import("../src/im/attention.js");
  await seedTask("t-failed");
  await db.update(tasks).set({ status: "failed", stage: null, workspaceNote: note }).where(eq(tasks.id, "t-failed"));
  const failedId = "t-failed-gemini";
  await db.insert(sessionTurns).values({ id: "execution-failed", sessionId: failedId, taskId: "t-failed",
    startedAt: at, endedAt: at, outcome: "failed" });
  const reason = "编译退出码 1，缺少依赖";
  appendSessionTrace("t-failed", failedId, at, { kind: "error", level: "notice", message: reason });
  const afterFailure = await runThrough("t-failed", ["gemini", "opencode"]);
  assert.ok(afterFailure.mine.every(call => !call.prompt.includes(note)));
  const view = await viewOf("t-failed");
  assert.equal(view?.turn?.kind, "failed");
  assert.equal((await extrasFor(view!)).failureNotice, reason);
  const sideHistory = (await sideChatHistory(await rowFor("t-failed"))).join("\n");
  assert.match(sideHistory, /别动数据库结构/);
  assert.doesNotMatch(sideHistory, /交卷了|debate_reply/);
  await continueTask("t-failed", "按意见执行");
  await waitForIdle("t-failed");
  assert.ok(calls.at(-1)!.prompt.includes(note));
  assert.match(calls.at(-1)!.prompt, /【讨论结果】/);
  assert.equal((await rowFor("t-failed")).workspaceNote, null);

  // ── ① 中途改了任务的执行器 ──
  await seedTask("t-switch");
  const switched = await runThrough("t-switch", ["opencode", "gemini"]);
  assert.deepEqual(switched.mine.map((call) => [call.agent, call.seq]), [["opencode", 1], ["gemini", 2]]);
  assert.deepEqual(switched.discussion.turns.map(t => t.speaker), switched.discussion.participants.map(p => p.guestId));
  const task = (await db.select().from(tasks).where(eq(tasks.id, "t-switch"))).at(0)!;
  assert.equal(task.status, "done", "讨论完任务还是原来的状态");
  assert.equal(task.stage, "verified");

  // 两位讨论者均与主执行器不同。
  await seedTask("t-three");
  const three = await runThrough("t-three", ["opencode", "qwen"]);
  const blind = three.mine;
  assert.deepEqual(blind.map((call) => call.agent), ["opencode", "qwen"]);
  for (const call of blind) {
    assert.ok(call.prompt.includes(attachment), `${call.agent} 第一段收到了发起时附的文件`);
    assert.ok(!call.prompt.includes("〔本任务还有其他智能体参与〕"), `${call.agent} 第一段不被告知实时记录在哪`);
  }
  const copy = join(root, "runs", "t-three", "discussions", three.discussion.id, "background", "gemini-t-three-gemini.md");
  for (const call of blind) assert.ok(call.prompt.includes(copy), "双方拿到相同背景");
  assert.equal(readFileSync(copy, "utf8"), "用户补充：别动数据库结构\n", "说完了副本还是发起那一刻的样子");
  assert.notEqual(readFileSync(join(root, "runs", "t-three", "t-three-gemini.md"), "utf8"), "用户补充：别动数据库结构\n",
    "实时记录照常往下写了（所以第一轮不能让它读）");
  assert.deepEqual(three.discussion.attachments, [attachment]);

  // ── ③ 另一位的旧会话时间领先（接力源机钟快 / 校过时）、还有一条读不到的旧记录；2 轮 ──
  await seedTask("t-clock");
  const ahead = new Date(Date.now() + 5 * 60_000).toISOString();
  await db.insert(sessions).values({ id: "t-clock-qwen", taskId: "t-clock", role: "single", agentType: "qwen", executor: "qwen",
    startedAt: ahead, turnStartedAt: ahead, endedAt: ahead, cwd: root });
  writeFileSync(join(root, "runs", "t-clock", "t-clock-qwen.md"), "qwen 之前说过的\n");
  await db.insert(sessions).values({ id: "t-clock-lost", taskId: "t-clock", role: "single", agentType: "kimi", executor: "kimi",
    startedAt: at, turnStartedAt: at, endedAt: at, cwd: root });
  const clock = await runThrough("t-clock", ["opencode", "gemini"], 2);
  assert.deepEqual(clock.mine.map((call) => [call.agent, call.seq]),
    [["opencode", 1], ["gemini", 2], ["opencode", 3], ["gemini", 4]], "正常发言一段都没被拒，走完 4 段");
  for (const call of clock.mine.filter((item) => item.seq !== null && item.seq <= 2)) {
    assert.match(call.prompt, /读不到了[^\n]*kimi（会话 t-clock-lost）/, `${call.agent} 被告知哪条旧记录读不到`);
  }
  const before4 = clock.mine.find((call) => call.seq === 4)!;
  const record4 = join(root, "runs", "t-clock", "discussions", clock.discussion.id, "spoken-before-4.md");
  assert.ok(before4.prompt.includes(record4), "第二轮起带着本场前面各段的完整记录");
  assert.ok(["opencode 第 1 段", "gemini 第 2 段", "opencode 第 3 段"].every((text) => readFileSync(record4, "utf8").includes(text)),
    "记录里有它自己第 2 段说的");
  assert.ok(!existsSync(join(root, "runs", "t-clock", "discussions", clock.discussion.id, "spoken-before-2.md")),
    "第一轮各写各的，不写这一份");
  const runDir = join(root, "runs", "t-clock");
  const receipts = readdirSync(runDir).filter((name) => name.endsWith(".md")).map((name) => readFileSync(join(runDir, name), "utf8")).join("\n");
  assert.match(receipts, /之前有 1 份对话记录读不到/, "开始那一句写明背景不全");

  assert.deepEqual(clock.discussion.lostBackground, [{ agentType: "kimi", role: "single" }],
    "读不到的那条旧记录在状态接口里，页面照它写");
  assert.deepEqual(three.discussion.lostBackground, [], "背景是全的就是空的");

  // ── ④ 推进出错：换下一位之前材料写不进盘 ──
  await seedTask("t-jam");
  jamAfter.set("t-jam", 2);
  const jammed = await runThrough("t-jam", ["opencode", "gemini"], 2, "failed");
  assert.match(jammed.discussion.note ?? "", /推进讨论时出错/, "断在哪、为什么写进记录（气泡读它）");
  assert.deepEqual(jammed.mine.map((call) => call.seq), [1, 2], "第 3 段没起跑");
  assert.equal(jammed.discussion.turns.some((turn) => turn.status === "speaking"), false, "不留一段「在说」却没人说");
  assert.equal(await discussionHolds("t-jam"), false, "收掉了就不再占着这条任务");
  chmodSync(discussionDir("t-jam", jammed.discussion.id), 0o755);
  jamAfter.delete("t-jam");
  await runThrough("t-jam", ["opencode", "gemini"], 1);

  // 说完直接结束，无需额外写合稿文件。
  await seedTask("t-jam-synthesis");
  jamAfter.set("t-jam-synthesis", 2);
  const noSynthesis = await runThrough("t-jam-synthesis", ["opencode", "gemini"], 1);
  assert.equal(noSynthesis.discussion.note, null);
  assert.equal(noSynthesis.mine.some((call) => call.seq === null), false, "没有合稿回合");
  assert.equal(await discussionHolds("t-jam-synthesis"), false);
  chmodSync(discussionDir("t-jam-synthesis", noSynthesis.discussion.id), 0o755);
  jamAfter.delete("t-jam-synthesis");
  const another = await runThrough("t-jam-synthesis", ["opencode", "gemini"], 1);
  assert.ok(another.discussion.participants.every(p => !noSynthesis.discussion.participants.some(prev => prev.guestId === p.guestId)));
  assert.equal(readdirSync(join(discussionDir("t-jam-synthesis", another.discussion.id), "background")).length, 1);

  await seedTask("t-new");
  await db.delete(sessions).where(eq(sessions.taskId, "t-new"));
  const opening = await runThrough("t-new", ["opencode", "gemini"]);
  const newDir = join(root, "runs", "t-new");
  const logs = readdirSync(newDir).filter(n => n.endsWith(".md")).map(n => readFileSync(join(newDir, n), "utf8")).join("\n");
  assert.equal(logs.match(/"phase":"start"/g)?.length, 1, "首场没有主会话时也有气泡起点");

  const { resumeOrRunTask } = await import("../src/task-resume.js");
  await resumeOrRunTask("t-new", { origin: "user" });
  await waitForIdle("t-new");
  const fresh = calls.at(-1)!;
  assert.equal(fresh.agent, "gemini");
  const context = await userMessageContext(SINGLE_ACTOR, { taskId: "t-new", sessionId: null, index: null });
  assert.match(context?.after?.text ?? "", /已收到讨论结果/, "首条执行会话在讨论之后，原始需求也只配执行回复");
  assert.equal(await hasLaunched("t-new"), true);
  assert.ok(!opening.mine.some(call => call.sessionId === fresh.sessionId));
  assert.match(fresh.prompt, /opencode 第 1 段：这么做/);
  assert.match(fresh.prompt, /gemini 第 2 段：这么做/);
  assert.doesNotMatch(fresh.prompt, /〔本任务还有其他智能体参与〕/);

  // 两个讨论者使用同名模型，其中一位和主执行器配置完全一致。
  await seedTask("t-codex");
  await db.insert(llmProviders).values(["A", "B"].map((name) => ({
    id: name, name, baseUrl: "https://example.invalid", apiKey: "fake", model: "m", createdAt: at,
  })));
  await db.insert(agents).values(["A", "B"].map((name) => ({
    id: name, name, type: "codex", providerId: name, isDefault: name === "A",
  })));
  await db.update(tasks).set({ agentType: "codex" }).where(eq(tasks.id, "t-codex"));
  await db.update(sessions).set({ agentType: "codex", cliSessionId: "original", turnModel: "m" }).where(eq(sessions.taskId, "t-codex"));
  await assert.rejects(() => startDiscussion("t-codex", { topic: "默认与显式", rounds: 1,
    guests: [{ agentType: "codex" }, { agentType: "codex", executorId: "A", model: "m" }] }), /执行器和模型相同/);
  const repeated = await runThrough("t-codex", [
    { agentType: "codex", executorId: "B", model: "m" }, { agentType: "codex", executorId: "A", model: "m" },
  ], 2);
  const { mine, discussion } = repeated;
  assert.deepEqual(discussion.participants.map((p) => p.label), ["codex@B · m", "codex@A · m"]);
  assert.deepEqual(mine.map((call) => call.model), ["m", "m", "m", "m"]);
  const [first, second] = mine.map((call) => call.sessionId);
  assert.equal(new Set([first, second, "original"]).size, 3);
  assert.deepEqual(mine.map((call) => call.sessionId), [first, second, first, second]);
  for (const call of mine.slice(0, 2)) assert.doesNotMatch(call.prompt, /这么做，理由如下/);
  assert.match(mine[2]!.prompt, /=== codex@A · m · 第 2 段 ===/);
  assert.match(mine[3]!.prompt, /=== codex@B · m · 第 3 段 ===/);
  const rows = await db.select().from(sessions).where(eq(sessions.taskId, "t-codex"));
  assert.equal(rows.length, 3);
  for (const [index, person] of discussion.participants.entries()) {
    const row = rows.find((s) => s.cliSessionId === mine[index]!.sessionId)!;
    assert.equal(row.executorId, person.executorId);
    assert.equal(row.discussionGuestId, person.guestId ?? null);
    assert.equal(row.role, "discussion");
  }
  await continueTask("t-codex", "临时问一句", { agent: "codex", executorId: "A", model: "m" });
  await waitForIdle("t-codex");
  assert.doesNotMatch(calls.at(-1)!.prompt, /【讨论结果】/);
  assert.equal(calls.at(-1)!.sessionId, "original");
  const { retryRouteFor } = await import("../src/task-retry-turn.js");
  const [codexTask] = await db.select().from(tasks).where(eq(tasks.id, "t-codex"));
  const originalRow = async () => (await db.select().from(sessions).where(eq(sessions.id, "t-codex-gemini")))[0]!;
  assert.equal(retryRouteFor(codexTask!, await originalRow()).retrySummoned, true);
  failNext.add("t-codex");
  await continueTask("t-codex", "第一次执行失败");
  await waitForIdle("t-codex");
  assert.match(calls.at(-1)!.prompt, /【讨论结果】/);
  const failed = await originalRow();
  assert.equal(failed.discussionReceipts, null, "派发失败不确认");
  const route = retryRouteFor(codexTask!, failed);
  assert.equal(route.agent, "codex");
  assert.equal(route.retrySummoned, false);
  await continueTask("t-codex", "照讨论结果执行", { ...route, resumeSessionId: failed.id });
  const main = calls.at(-1)!;
  assert.equal(main.sessionId, "original");
  assert.match(main.prompt, /照讨论结果执行/);
  assert.match(main.prompt, /未确认共识/);
  assert.match(main.prompt, /codex 第 3 段：这么做/);
  assert.match(main.prompt, /codex 第 4 段：这么做/);
  assert.doesNotMatch(main.prompt, /codex 第 [12] 段/);
  await waitForIdle("t-codex");
  assert.deepEqual(JSON.parse((await originalRow()).discussionReceipts!), [discussion.id]);
  await continueTask("t-codex", "旁路验证", { sideTurn: true, system: "run" });
  await waitForIdle("t-codex");
  assert.doesNotMatch(calls.at(-1)!.prompt, /【讨论结果】/);
  await continueTask("t-codex", "补充说明");
  await waitForIdle("t-codex");
  assert.equal(calls.at(-1)!.sessionId, "original");
  assert.doesNotMatch(calls.at(-1)!.prompt, /【讨论结果】/, "正常续聊不反复注入同一场讨论");
  // 新建的讨论会话较晚，但任务通知、交付、复盘和顾问材料仍然只取执行记录。
  const { appendTaskTimeline, alertLine } = await import("../src/task-timeline.js");
  const { replyFiles } = await import("../src/reply-files.js");
  const { pendingUnits } = await import("../src/retro/units.js");
  const { transcriptsOf } = await import("../src/advice/materials.js");
  const { collectSessionFiles } = await import("../src/handoff-collect.js");
  const { capabilityReportFor } = await import("../src/handoff-capability.js");
  const { sessionSettlementNote } = await import("../src/single-run-settle.js");
  const isolated = (await db.select().from(sessions).where(eq(sessions.taskId, "t-three"))).filter(s => s.role === "discussion");
  assert.equal(isolated.length, 2);
  const fileOf = (id: string) => join(root, "runs", "t-three", id + ".md");
  writeFileSync(fileOf(isolated[0]!.id), "[草稿](/tmp/draft.pdf)\n");
  writeFileSync(fileOf("t-three-gemini"), "[结果](/tmp/result.pdf)\n");
  assert.equal(await appendTaskTimeline("t-three", alertLine("验收失败")), true);
  assert.match(readFileSync(fileOf("t-three-gemini"), "utf8"), /验收失败/);
  for (const row of isolated) assert.doesNotMatch(readFileSync(fileOf(row.id), "utf8"), /验收失败/);
  assert.deepEqual((await replyFiles("t-three", reason => assert.fail(String(reason)))).map(f => f.path), ["/tmp/result.pdf"]);
  assert.deepEqual(await pendingUnits({ taskId: "t-three" }), []);
  assert.deepEqual(await transcriptsOf("t-three"), ["执行者 gemini：" + fileOf("t-three-gemini")]);
  assert.equal(sessionSettlementNote("discussion", { restored: true, note: "主会话异常" }), null);
  assert.deepEqual((await collectSessionFiles(isolated, root, true)).notes, []);
  const report = await capabilityReportFor("t-three", { agents: [] } as never);
  assert.deepEqual(report.gaps.map(g => g.slot), ["task"], "讨论 CLI 不影响接力检查");
  console.log("discussion dispatch ok");
} catch (error) {
  failure = error;
} finally {
  await releaseTmpDb().catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
}
if (failure) {
  console.error(failure);
  process.exit(1);
}
process.exit(0);
