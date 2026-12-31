// 讨论（回复框里 @ 人来回几段）的服务端回归：server/src/discussion.ts + talk/segments.ts。
//
// 盯的是这一场**停在哪、交给谁、落成什么样**，不是措辞：
//   · 第一轮各写各的：那几段的提示词里没有别人的发言，第二轮起才带上；
//   · 到轮数或双方确认一致直接结束，执行器只接收最终意见；
//   · 各方的配置发起时定死：中途改了任务的执行器，这一场照旧由原来那位说；交卷时核此刻在说的是不是这一段该说的人；
//   · 发起时附的图和文件各方第一段都带上；讨论之前的背景是发起那一刻截下的只读副本、整份交给每一方，第一轮不告诉它实时记录在哪；
//   · 交卷认回合身份：令牌是此刻这一回合的、实际起跑的是这一段该说的那一位；
//   · 两位讨论者按选择顺序发言，全程只讨论不改文件；
//   · 停下、某一方没交卷：这一场记成断了，断在哪写进记录（刷新读的就是它），可以再发起一场；
//   · 整场都是旁路回合：任务原来是什么状态、验收阶段是什么，说完还是什么；
//   · 讨论期间用户发的话排着（投递判定按「等」），说完才放；
//   · 审查辩论共用同一张表，它的读法不因此串进讨论（反之亦然）。
//
// 全程**一直占着回合**（同 test-free-review-dispute）：每一段都是 `continueWhenIdle` 起的，回合占着它就只
// 排队不起跑——测试隔离环境本来也禁止真起执行器。占的身份是 side：讨论的每一段都是旁路回合。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { releaseTmpDb } from "./tmp-db.js";

const root = mkdtempSync(join(tmpdir(), "navi-discussion-"));
process.env.NAVI_DB = join(root, "ash.db");
process.env.NAVI_RUNS_DIR = join(root, "runs");

let failure: unknown = null;
try {
  const { ensureSchema, db } = await import("../src/db/index.js");
  const { agents, freeReviewDebateTurns, freeReviewDebates, freeReviewRounds, freeReviewRuns, projects, scheduledMessages, sessions, sessionTurns, tasks } =
    await import("../src/db/schema.js");
  const { createTasks } = await import("../src/task-store.js");
  const { bindTurnToken, claimTurn } = await import("../src/runs.js");
  const {
    discussionHolds, discussionViews, reconcileDiscussions, segmentPromptFor, segmentTurnOptions,
    settleDiscussionTurn, startDiscussion, submitDiscussionStatement,
  } = await import("../src/discussion.js");
  const { discussionResultsFor } = await import("../src/discussion-result.js");
  const { activeTalkOf, speakingTurnOf } = await import("../src/talk/segments.js");
  const { activeDebateOf, debatesOfRound, startFreeReviewDebate } = await import("../src/free-review-debate.js");
  const { afterSettlement } = await import("../src/settle-status.js");
  const { freeWorkflowState } = await import("../src/free-workflow.js");
  const { deliveryVerdictOf } = await import("../src/pending-delivery-facts.js");
  const { discussionAgreed } = await import("@navi/shared/discussion");

  await ensureSchema();
  const at = new Date().toISOString();
  await db.insert(projects).values({ id: "p", name: "discussion", repoPath: root, createdAt: at });

  /** 一条跑过的普通任务（主执行器 claude），回合一直占着（side）。 */
  async function seedTask(id: string, patch: Partial<typeof tasks.$inferInsert> = {}) {
    await createTasks([{
      id, projectId: "p", title: id, body: "把幽灵回合锁的处理方案定下来", mode: "single", status: "done",
      agentType: "claude", autoTitle: false, workflowMode: "free", useWorktree: false,
      createdAt: at, updatedAt: at, ...patch,
    }]);
    assert.equal(claimTurn(id, "side"), true);
  }
  const rejects = async (fn: () => Promise<unknown>, needle: string, message: string) => {
    await assert.rejects(fn, (error: Error) => {
      assert.ok(error.message.includes(needle), `${message}（实际：${error.message}）`);
      return true;
    }, message);
  };
  const talkOf = async (taskId: string) => (await activeTalkOf(taskId, "discussion", ["running", "synthesizing"]))!;
  // 此刻在跑的是哪一位：起跑时跟令牌一起绑进回合身份（交卷时服务端按它核对是不是这一段该说的人）。
  // 顺手留一条会话行：讨论之前的背景从会话记录里截。
  let tick = Date.parse(at);
  let tokens = 0;
  async function running(taskId: string, agentType: string, guestId?: string) {
    const id = `${taskId}-${agentType}`;
    const turnStartedAt = new Date(++tick).toISOString();
    if ((await db.select().from(sessions).where(eq(sessions.id, id))).length) {
      await db.update(sessions).set({ turnStartedAt }).where(eq(sessions.id, id));
    } else {
      await db.insert(sessions).values({ id, taskId, role: "single", agentType, executor: agentType, startedAt: turnStartedAt, turnStartedAt });
    }
    const token = `turn-${++tokens}`;
    bindTurnToken(taskId, token, agentType, guestId);
    return token;
  }
  /** 这一段该说的人（或 `as` 指的那位）开口交卷。 */
  const say = async (taskId: string, summary: string, agreed?: boolean, as?: string) => {
    const turn = await speakingTurnOf(await talkOf(taskId));
    const person = (await discussionViews(taskId)).at(-1)!.participants.find((p) => p.guestId === turn?.side);
    const token = await running(taskId, as ?? person?.agentType ?? "claude", person?.guestId);
    return submitDiscussionStatement(taskId, { summary, statement: `${summary}——展开说：依据、代价和取舍。`, agreed }, { turnToken: token });
  };
  const SPEAK_ONLY = "不要改动任何文件、不要提交、不要跑会改变状态的命令";

  // ── 纯规则：谁先说、什么算谈拢 ──
  const done = (seq: number, speaker: string, agreed: boolean | null) => ({ seq, speaker, agreed, status: "done" });
  const two = ["codex", "claude"];
  const three = ["codex", "gemini", "claude"];
  assert.equal(discussionAgreed([done(1, "codex", null), done(2, "claude", null)], two), false, "第一轮各写各的，谈不上一致");
  assert.equal(discussionAgreed([done(1, "codex", null), done(2, "claude", null), done(3, "codex", true)], two), false,
    "两方时只有一方表态不算：另一位还没表过态");
  assert.equal(discussionAgreed([done(1, "codex", null), done(2, "claude", null), done(3, "codex", true), done(4, "claude", true)], two), true,
    "两方都表态谈拢才收");
  assert.equal(discussionAgreed([done(1, "codex", null), done(2, "gemini", null), done(3, "claude", null),
    done(4, "codex", true), done(5, "gemini", true), done(6, "claude", false)], three), false,
  "三方时两位客人认了、主执行器最新明说不一致，不算谈拢");
  assert.equal(discussionAgreed([done(1, "codex", null), done(2, "gemini", null), done(3, "claude", null),
    done(4, "codex", true), done(5, "gemini", true), done(6, "claude", true)], three), true, "三方各自最新那段都认了才算");
  assert.equal(discussionAgreed([done(1, "codex", null), done(2, "claude", null), done(3, "codex", true), done(4, "claude", true),
    done(5, "codex", false)], two), false, "谁最新那段改口了就不算：谈拢看的是此刻");
  assert.equal(discussionAgreed([done(1, "codex", true), done(2, "claude", true)], two), false, "第一轮的表态不算");

  // ── ① 两方 3 轮：发起、第一轮各写各的、两方都表态谈拢提前结束、回到原样 ──
  await seedTask("t-two", { stage: "awaiting_acceptance", executorId: "claude-x", model: "opus-test", reasoningEffort: "max" });
  // 讨论之前这条任务已经聊过：主执行器那份对话记录里有用户后来补的约束。
  await running("t-two", "claude");
  const liveTranscript = join(root, "runs", "t-two", "t-two-claude.md");
  mkdirSync(join(root, "runs", "t-two"), { recursive: true });
  writeFileSync(liveTranscript, "用户补充：别动数据库结构\n");
  await seedTask("t-same", { agentType: "codex" });
  await rejects(() => startDiscussion("t-same", { topic: "选哪条路", rounds: 2, guests: [{ agentType: "codex" }] }),
    "请选择两位讨论者", "任务执行器不自动补位");
  await rejects(() => startDiscussion("t-same", { topic: "x", rounds: 2, guests: [
    { agentType: "codex", model: "m" }, { agentType: "codex", model: " m " },
  ] }), "执行器和模型相同", "两名客人配置相同不能发");
  await startDiscussion("t-same", { topic: "两种模型", rounds: 3, guests: [
    { agentType: "codex", model: "m1" }, { agentType: "codex", model: "m2" },
  ] });
  const same = (await discussionViews("t-same"))[0]!;
  const sides = same.participants.map((item) => item.guestId ?? item.agentType);
  assert.equal(new Set(sides).size, 2);
  const submit = (guestId?: string) => {
    bindTurnToken("t-same", "current", "codex", guestId);
    return submitDiscussionStatement("t-same", { summary: "看法", statement: "展开看法", agreed: true }, { turnToken: "current" });
  };
  await rejects(() => submit(), "轮到 codex@", "主执行器不能代同类型客人交卷");
  await rejects(() => submit(same.participants[1]!.guestId), "轮到 codex@", "另一位同类型客人也不能代交");
  for (let i = 0; i < 4; i++) {
    assert.equal((await talkOf("t-same")).status, "running", "全员表态前不能提前谈拢");
    const receipt = await submit(same.participants[i % 2]!.guestId);
    assert.equal(receipt.speaker, sides[i % 2]);
    await settleDiscussionTurn("t-same", true, "single");
  }
  assert.equal((await discussionViews("t-same"))[0]!.outcome, "agreed");
  await db.insert(agents).values(["claude", "codex"].map(type => ({ id: type + "-x", name: type, type })));
  const guests = [{ agentType: "codex" }, { agentType: "claude" }];
  await rejects(() => startDiscussion("t-two", { topic: "  ", rounds: 2, guests }),
    "先写下要讨论什么", "空话题不收");
  await rejects(() => startDiscussion("t-two", { topic: "x", rounds: 5, guests: [{ agentType: "codex" }] }),
    "来回几轮", "轮数只有四档");
  const first = await startDiscussion("t-two", {
    topic: "幽灵回合锁走哪条路？", rounds: 3, attachments: ["shot.png"],
    guests: [{ agentType: "codex", executorId: "codex-x", model: "gpt-test", reasoningEffort: "high" },
      { agentType: "claude", executorId: "claude-x", model: "opus-test", reasoningEffort: "max" }],
  });
  assert.equal(await discussionHolds("t-two"), true, "开了就占着这条任务的回合");
  let talk = await talkOf("t-two");
  assert.equal(talk.id, first.discussionId);
  assert.equal(talk.kind, "discussion");
  const [a, b] = (await discussionViews("t-two"))[0]!.participants.map(p => p.guestId);
  assert.ok(a && b && a !== b);
  assert.equal((await speakingTurnOf(talk))?.side, a);
  // 切换任务执行器不改变开场时选定的双方。
  await db.update(tasks).set({ agentType: "qwen", executorId: null, model: null, reasoningEffort: null }).where(eq(tasks.id, "t-two"));
  const background = JSON.parse(talk.background ?? "[]") as { agentType: string; role: string; sessionId: string; path: string }[];
  assert.deepEqual(background.map((item) => item.agentType), ["claude"], "发起那一刻截下了本任务的对话记录");
  assert.equal(readFileSync(background[0]!.path, "utf8"), "用户补充：别动数据库结构\n", "副本就是发起那一刻的内容");
  assert.ok(readFileSync(liveTranscript, "utf8").includes("开始讨论"), "实时记录之后照常往下写");

  const seg1 = await segmentPromptFor("t-two", talk, (await speakingTurnOf(talk))!);
  assert.equal(seg1.speaker.agentType, "codex");
  assert.match(seg1.prompt, /幽灵回合锁走哪条路？/, "每一段都带着用户发起时写的那句话");
  assert.match(seg1.prompt, /各写各的/, "第一轮明说各写各的");
  assert.ok(seg1.prompt.includes(background[0]!.path), "被叫来的人拿到讨论之前的背景：那份副本");
  assert.ok(seg1.prompt.includes(join(root, "runs", "t-two")), "第一轮点名别读的是实时记录那个目录");
  assert.ok(seg1.prompt.includes(SPEAK_ONLY), "只说话不改文件那一句送到了被叫来的人");
  const guestOptions = segmentTurnOptions(seg1.speaker, true, ["shot.png"]);
  assert.equal(guestOptions.sideTurn, true, "每一段都是旁路回合：任务状态与验收阶段原样不动");
  assert.equal((guestOptions as { agent?: string }).agent, "codex", "被叫来的人按它被叫时的那一套跑");
  assert.equal((guestOptions as { executorId?: string }).executorId, "codex-x");
  assert.deepEqual((guestOptions as { attachments?: string[] }).attachments, ["shot.png"], "第一轮带上用户附的图");
  assert.equal((guestOptions as { withholdPeerNotice?: boolean }).withholdPeerNotice, true, "第一轮不告诉它实时记录在哪");
  const later = segmentTurnOptions(seg1.speaker, false, ["shot.png"]);
  assert.equal((later as { attachments?: string[] }).attachments, undefined, "第二轮起不再重发附件");
  assert.equal((later as { withholdPeerNotice?: boolean }).withholdPeerNotice, true);

  await rejects(() => say("t-two", "qwen 冒名", false, "qwen"), "轮到 codex 发言", "此刻在说的不是这一段该说的人，交不了卷");
  await running("t-two", "codex");
  await rejects(() => submitDiscussionStatement("t-two", { summary: "旧回合", statement: "上一回合留下的调用" }, { turnToken: "turn-old" }),
    "轮到 codex 发言", "令牌不是此刻这一回合的，就算执行器对得上也交不了");

  const r1 = await say("t-two", "codex：让收尾每一步自己带时限", true);
  assert.equal(r1.blind, true);
  assert.equal(r1.agreed, null, "第一轮的表态不算数（还没看过别人的）");
  assert.equal(r1.agreedIgnored, true, "传了也要明说被忽略");
  await rejects(() => say("t-two", "再交一次"), "已经交过卷了", "一段只认第一次交卷");
  // 结算走真入口：讨论排在审查那一路之前收。
  await afterSettlement("t-two", "done", false, true, "single");
  talk = await talkOf("t-two");
  const turn2 = (await speakingTurnOf(talk))!;
  assert.equal(turn2.seq, 2);
  assert.equal(turn2.side, b);
  const seg2 = await segmentPromptFor("t-two", talk, turn2);
  assert.ok(!seg2.prompt.includes("让收尾每一步自己带时限"),
    "第一轮互相看不到：第二位第一段的提示词里不许有 codex 第一段的发言");
  assert.ok(seg2.prompt.includes(SPEAK_ONLY), "只说话不改文件那一句送到了第二位");
  assert.ok(seg2.prompt.includes(background[0]!.path));
  const secondOptions = segmentTurnOptions(seg2.speaker, true, ["shot.png"]);
  assert.equal(secondOptions.agent, "claude", "第二位配置固定，不跟任务此刻的执行器走");
  assert.equal(secondOptions.executorId, "claude-x");
  assert.equal(secondOptions.model, "opus-test");
  assert.equal(secondOptions.reasoningEffort, "max");
  assert.deepEqual((secondOptions as { attachments?: string[] }).attachments, ["shot.png"], "第二位第一段同样带上附件");
  assert.equal(secondOptions.sideTurn, true);
  await rejects(() => say("t-two", "qwen 冒名", false, "qwen"), "轮到 claude 发言", "任务执行器改成了 qwen，它也替不了 claude 这一段");

  await say("t-two", "claude：也不赞成手动放开，卡住时留一条提示");
  await settleDiscussionTurn("t-two", true, "single");
  talk = await talkOf("t-two");
  const turn3 = (await speakingTurnOf(talk))!;
  assert.equal(turn3.side, a, "第二轮还是被叫来的人先");
  const seg3 = await segmentPromptFor("t-two", talk, turn3);
  assert.ok(seg3.prompt.includes("也不赞成手动放开"), "第二轮起带上别人上一段之后说的");
  assert.ok(!seg3.prompt.includes("让收尾每一步自己带时限——"), "自己说过的不再重发（它自己的会话里有）");
  assert.ok(seg3.prompt.includes("agreed=true"), "第二轮起告诉它怎么表态谈拢");

  await say("t-two", "codex：补一条先修那处泄漏，谈拢了", true);
  await settleDiscussionTurn("t-two", true, "single");
  talk = await talkOf("t-two");
  assert.equal(talk.status, "running", "只有一方表态谈拢不收：另一位还没表态");
  assert.equal((await speakingTurnOf(talk))?.side, b);
  await say("t-two", "claude：同意，谈拢了", true);
  await settleDiscussionTurn("t-two", true, "single");
  assert.equal(await settleDiscussionTurn("t-two", true, "single"), false, "没有额外合稿回合");
  const finished = (await discussionViews("t-two")).at(0)!;
  assert.equal(finished.status, "finished");
  assert.equal(finished.outcome, "agreed");
  assert.equal(finished.note, null);
  assert.equal(finished.turns.length, 4);
  assert.deepEqual(finished.turns.map((item) => item.speaker), [a, b, a, b]);
  assert.equal(finished.turns.at(-1)?.agreed, true);
  assert.equal(finished.rounds, 3);
  assert.deepEqual(finished.attachments, ["shot.png"], "发起时附的图记在这一场上（会话里发起那一句照它摆）");
  assert.deepEqual(finished.lostBackground, [], "发起前的记录都读得到：没有缺的");
  assert.ok(finished.participants.every(p => !p.host && p.guestId));
  // 时间线上讨论的那几句都带着是哪一场（会话里的气泡按它配记录）。
  const notes = readdirSync(join(root, "runs", "t-two")).filter((name) => name.endsWith(".md"))
    .flatMap((name) => readFileSync(join(root, "runs", "t-two", name), "utf8").split("\n"))
    .filter((line) => line.includes('"kind":"discussion"'))
    .map((line) => JSON.parse(line.slice(line.indexOf("{"))) as { at: string; notice: { discussionId: string; phase: string } })
    .sort((a, b) => a.at.localeCompare(b.at));
  assert.deepEqual([...new Set(notes.map((item) => item.notice.discussionId))], [first.discussionId]);
  assert.deepEqual(notes.map((item) => item.notice.phase), ["start", "segment", "segment", "segment", "segment", "end"]);
  assert.equal(await discussionHolds("t-two"), false, "结束后回合还给任务");
  const after = (await db.select().from(tasks).where(eq(tasks.id, "t-two"))).at(0)!;
  assert.equal(after.status, "done", "讨论完任务还是原来的状态");
  assert.equal(after.stage, "awaiting_acceptance", "验收阶段原样不动");
  assert.equal((await db.select().from(freeReviewRuns).where(eq(freeReviewRuns.taskId, "t-two"))).length, 0,
    "讨论不算一轮审查");

  const result = (await discussionResultsFor("t-two"))!.text;
  assert.match(result, /双方已达成共识/);
  assert.match(result, /先修那处泄漏/);
  assert.match(result, /同意，谈拢了/);
  assert.doesNotMatch(result, /手动放开|让收尾每一步/);
  assert.equal(readFileSync(background[0]!.path, "utf8"), "用户补充：别动数据库结构\n", "说完了副本还是发起那一刻的样子");

  // ── ② 到了轮数就收：1 轮 = 各写一段 ──
  await seedTask("t-one");
  await startDiscussion("t-one", { topic: "要不要拆文件", rounds: 1, guests });
  await say("t-one", "codex：拆");
  await settleDiscussionTurn("t-one", true, "single");
  await say("t-one", "claude：拆，按职责", true);
  await settleDiscussionTurn("t-one", true, "single");
  const one = (await discussionViews("t-one"))[0]!;
  assert.equal(one.status, "finished");
  assert.equal(one.outcome, "rounds");
  assert.match((await discussionResultsFor("t-one"))!.text, /未确认共识/);

  // 两位讨论者都可与主执行器不同。
  await seedTask("t-three");
  await startDiscussion("t-three", { topic: "两方", rounds: 2, guests: [{ agentType: "codex" }, { agentType: "gemini" }] });
  const speakers: string[] = [];
  for (let seq = 1; seq <= 4; seq++) {
    const current = await talkOf("t-three");
    if (current.status !== "running") break;
    speakers.push((await segmentPromptFor("t-three", current, (await speakingTurnOf(current))!)).speaker.agentType);
    const prompt = (await segmentPromptFor("t-three", current, (await speakingTurnOf(current))!)).prompt;
    assert.ok(prompt.includes(SPEAK_ONLY), `第 ${seq} 段的提示词里有「只说话不改文件」`);
    await say("t-three", `第 ${seq} 段`, seq === 4);
    await settleDiscussionTurn("t-three", true, "single");
  }
  assert.deepEqual(speakers, ["codex", "gemini", "codex", "gemini"]);
  assert.equal((await discussionViews("t-three"))[0]!.outcome, "rounds");
  await rejects(() => startDiscussion("t-three", { topic: "三方", rounds: 1, guests: [{ agentType: "codex" }, { agentType: "gemini" }, { agentType: "grok" }] }),
    "请选择两位讨论者", "不允许第三方");

  // ── ④ 停下：如实记下断在哪，刷新（重读）后还在，可以再发起 ──
  await seedTask("t-stop");
  await startDiscussion("t-stop", { topic: "停", rounds: 2, guests });
  await say("t-stop", "codex：第一段");
  await settleDiscussionTurn("t-stop", true, "single");
  await settleDiscussionTurn("t-stop", false, "single");
  const stopped = (await discussionViews("t-stop")).at(0)!;
  assert.equal(stopped.status, "failed", "按了停止，这一场就停，不接着让下一位说");
  assert.match(stopped.note ?? "", /claude 第 2 段被停下/, "断在哪一段、谁那一段，落进记录（气泡读它）");
  assert.equal(await discussionResultsFor("t-stop"), null, "中断不交接");
  assert.equal(stopped.turns.at(-1)?.status, "error", "没说完的那段记成 error，不留 speaking 让气泡一直转");
  assert.equal(await discussionHolds("t-stop"), false, "断了就把回合还给任务");
  const again = await startDiscussion("t-stop", { topic: "再来", rounds: 1, guests });
  assert.notEqual(again.discussionId, stopped.id, "能重新发起：是新的一场，旧记录照留");
  assert.equal((await discussionViews("t-stop")).length, 2);

  // 旧主会话已经失败，turnModel 已经写成了新模型。
  const { pickTurnSession } = await import("../src/turn-session-pick.js");
  const { turnBreakText, turnInterruptionOf } = await import("../src/turn-interruption.js");
  const taskId = "t-switch";
  const sessionId = "host-switch";
  await seedTask(taskId, { agentType: "codex", model: "gpt-6.3-astra" });
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
  await db.insert(sessions).values({ id: sessionId, role: "single", taskId, agentType: "codex", executor: "codex",
    cliSessionId: "mock.thread", startedAt: at, turnStartedAt: at, turnModel: "gemini-4-neon-high" });
  const pickHost = (model: string | null, name?: import("@navi/shared/cli-commands").CliCommand["name"]) => pickTurnSession({
    taskId, task: task!, agent: "codex", sessionRole: "single", model, profileId: null, runOwner: null, slash: name ? { name, args: "", text: "/" + name } : null,
  });
  for (const name of ["compact", "review", "plan", "goal", "fork"] as const) {
    await rejects(() => pickHost("gpt-5.4", name), "/" + name, "不兼容的历史不能带进原生命令");
  }
  for (const name of ["new", "clear"] as const) assert.equal((await pickHost("gpt-5.4", name)).resuming, false);
  for (const model of ["o1", "openai/o3-mini", "o4-mini", null]) assert.equal((await pickHost(model)).reseed, true);
  const switched = await pickHost("gpt-6.3-astra");
  assert.deepEqual([switched.prev?.id, switched.resuming, switched.reseed], [sessionId, true, true], "保留原会话行，重建对话，不重放跨模型工具调用");
  assert.equal((await pickHost("gemini-4-neon-high")).reseed, false);
  await db.update(sessions).set({ turnModel: "gpt-6.3-astra", exitStatus: 1 }).where(eq(sessions.id, sessionId));
  assert.equal((await pickHost("gpt-6.2-astra")).reseed, false, "同系列模型不因退出码丢掉原生上下文");
  assert.equal((await pickHost("gemini-4-neon-high")).reseed, true, "反向切换也保留文字、隔离工具记录");
  const rejection = { exitStatus: 1, verdict: null, error: {
    message: "执行诊断：" + JSON.stringify({ error: { code: "string_above_max_length",
      message: "Invalid 'input[6].call_id': string too long. Expected a string with maximum length 64, but got a string with length 2131 instead." } }),
  } };
  await db.insert(sessionTurns).values({ id: "failed-turn", sessionId, taskId, startedAt: at, endedAt: at, outcome: "failed",
    interruption: JSON.stringify(turnInterruptionOf(taskId, sessionId, at, rejection)) });
  assert.equal((await pickHost("gpt-6.3-astra")).reseed, true, "升级前已失败的会话不能再次回放同一条过长的调用 ID");
  await rejects(() => pickHost("gpt-6.3-astra", "fork"), "重建上下文", "旧会话已发生过 call_id 错误也不能复制");
  await startDiscussion(taskId, { topic: "中止原因", rounds: 2, guests: [...guests].reverse() });
  await say(taskId, "第一段");
  await settleDiscussionTurn(taskId, true, "single");
  await afterSettlement(taskId, "done", false, false, "single", true, true, {
    sessionId, stopped: null, broke: turnBreakText(taskId, sessionId, at, rejection),
  });
  const interrupted = (await discussionViews(taskId))[0]!;
  assert.match(interrupted.note ?? "", /codex 第 2 段失败.*工具调用 ID.*2131.*64/);
  assert.equal(interrupted.turns[0]?.summary, "第一段");

  // ── ⑤ 没交卷：某一方没能发言 ──
  await seedTask("t-silent");
  await startDiscussion("t-silent", { topic: "沉默", rounds: 2, guests });
  await settleDiscussionTurn("t-silent", true, "single");
  const silent = (await discussionViews("t-silent")).at(0)!;
  assert.equal(silent.status, "failed");
  assert.match(silent.note ?? "", /codex 第 1 段说完没有交卷/);

  // ── ⑥ 只有 side 回合交得了卷 ──
  await createTasks([{
    id: "t-role", projectId: "p", title: "t-role", body: "b", mode: "single", status: "done",
    agentType: "claude", autoTitle: false, workflowMode: "free", useWorktree: false, createdAt: at, updatedAt: at,
  }]);
  assert.equal(claimTurn("t-role", "single"), true);
  await startDiscussion("t-role", { topic: "身份", rounds: 1, guests });
  await rejects(() => say("t-role", "冒名"), "只有它这一段的回合能交卷", "普通回合交不了讨论的一段");

  // ── ⑦ 门禁：在跑、在等答复、在辩论 / 讨论时都开不了；讨论期间别的也等着 ──
  await seedTask("t-busy", { status: "running" });
  await rejects(() => startDiscussion("t-busy", { topic: "x", rounds: 1, guests }),
    "任务正在跑", "任务在跑时不开讨论");
  await seedTask("t-ask", { status: "paused", question: "选哪个？" });
  await rejects(() => startDiscussion("t-ask", { topic: "x", rounds: 1, guests }),
    "等着答复", "在等答复时不开");
  await rejects(() => startDiscussion("t-role", { topic: "x", rounds: 1, guests }),
    "已经在讨论了", "一条任务同时只有一场");
  // 讨论期间不许开辩论（辩论跟讨论同一张表，辩论那一路也不许把讨论读成辩论）。
  const runId = "t-role-run";
  await db.insert(freeReviewRuns).values({
    id: runId, taskId: "t-role", reviewerId: "r", reviewerName: "审查者", agentType: "codex", checkMode: "logic",
    retryLimit: 1, currentRound: 1, status: "stopped", createdAt: at, updatedAt: at, finishedAt: at,
  });
  await db.insert(freeReviewRounds).values({
    id: `${runId}-round`, runId, round: 1, status: "failed", conclusion: "verify_failed", reportMarkdown: "r",
    startedAt: at, endedAt: at, disputeReason: "不认", disputeAt: at,
  });
  assert.equal(await activeDebateOf("t-role"), null, "讨论不会被当成正在进行的辩论");
  await rejects(() => startFreeReviewDebate("t-role", { exchanges: 1 }), "正在讨论", "讨论期间不开辩论");
  assert.deepEqual(await debatesOfRound(`${runId}-round`), [], "辩论的读法不串进讨论");

  // 讨论期间用户发的话排着：投递判定按「等」，说完才放。
  await db.insert(scheduledMessages).values({
    id: "m-held", taskId: "t-role", text: "我补一句", mode: "queued", status: "pending", sendAt: at, createdAt: at,
  });
  const message = (await db.select().from(scheduledMessages).where(eq(scheduledMessages.id, "m-held"))).at(0)!;
  const role = (await db.select().from(tasks).where(eq(tasks.id, "t-role"))).at(0)!;
  const held = await deliveryVerdictOf({ ...message, afterEndedAt: null } as never, role, new Date());
  assert.equal(held.verdict.action, "wait", "讨论期间用户发的话不送：插进两段之间会被当成讨论的一段");
  assert.equal(held.facts.discussing, true);
  const { scheduledWaitText } = await import("@navi/shared/scheduled-message-wait");
  assert.equal(scheduledWaitText({ kind: "discussion" }), "讨论结束后发送");

  // ── ⑧ 状态快照带上讨论（会话里的气泡、「审议」格都读它）──
  const state = await freeWorkflowState("t-two");
  assert.equal(state.discussions.length, 1, "只有讨论没有审查的任务，快照里照样有它");
  assert.equal(state.discussions[0]?.topic, "幽灵回合锁走哪条路？");
  assert.equal(state.discussions[0]?.participants.find((item) => !item.host)?.model, "gpt-test");
  assert.equal(state.reviews.length, 0);

  // ── ⑨ 重启对账：没有回合在跑的讨论收掉，用户排着的话才放得出去 ──
  await createTasks([{
    id: "t-orphan", projectId: "p", title: "t-orphan", body: "b", mode: "single", status: "done",
    agentType: "claude", autoTitle: false, workflowMode: "free", useWorktree: false, createdAt: at, updatedAt: at,
  }]);
  const participants = JSON.stringify([
    { agentType: "codex", executorId: null, model: null, reasoningEffort: null, host: false },
    { agentType: "claude", executorId: null, model: null, reasoningEffort: null, host: true },
  ]);
  await db.insert(freeReviewDebates).values([
    { id: "orphan-a", kind: "discussion", roundId: "", runId: "", round: 0, taskId: "t-orphan", status: "running",
      exchanges: 1, currentSeq: 1, topic: "a", participants, startedAt: at, updatedAt: at },
  ]);
  await db.insert(freeReviewDebateTurns).values({
    id: "orphan-a-1", debateId: "orphan-a", seq: 1, side: "codex", statement: null, status: "speaking", startedAt: at,
  });
  await reconcileDiscussions();
  const orphan = (await discussionViews("t-orphan")).at(0)!;
  assert.equal(orphan.status, "failed", "进程死在两段之间的讨论要收掉，否则这条任务的话永远排着");
  assert.match(orphan.note ?? "", /服务重启/);
  assert.equal((await discussionViews("t-role")).at(0)?.status, "running", "回合还占着的不碰");
  await db.update(freeReviewDebates).set({ status: "synthesizing" }).where(eq(freeReviewDebates.id, "orphan-a"));
  await reconcileDiscussions();
  const synthesizing = (await discussionViews("t-orphan")).at(0)!;
  assert.equal(synthesizing.status, "finished", "合稿没写完也收：讨论本身已经说完了");
  assert.match(synthesizing.note ?? "", /合稿还没写完/);

  console.log("discussion ok");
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
