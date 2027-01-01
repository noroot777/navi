// 「Bot 说完了」的系统通知（docs/bots.md §7「通知」，server/src/bot/notify.ts、notify-rules.ts）。
//
// ① 正文：取最后一次动手之后那段话开头的一两句，去掉 Markdown 记号，任务卡片换成标题，密钥打码，太长截断；
// ② 弹：回答用户的话；定时到点说了话；自己挂的哨兵有了结果说了话；任务提问的回报（转问、代答都算）；完成 / 失败的回报上
//    没声明只是复述（recap_only）的，声明之后又来了一批的（时钟往回跳也一样），记录缺号分不出先后的；回报那一轮里用户插了话；停下来用 ask_question 提问（没说话也弹，正文是那一问）；没说完就失败但说了话的；
// ③ 不弹：没说话；被停下的；声明了只是复述任务完成、失败、没过验证、审查结论的；压缩、清空（不开回合）；已经在别处看过这一轮的；
//    删掉了那句回复的；停机前说完、隔了一小时以上才启动的；
// ④ 身份：标题是 Bot 的名字，任务是它的对话，主人是它的主人，同一轮只弹一次（事件重复、重复对账、重启都一样）；看过更早的
//    一轮不算看过这一轮；别的任务不归这里；
// ⑤ 升级：头一回启用时已经收口的回合只记底；启用那一刻还在跑的那一轮，说完照弹；没记成底之前不弹；
// ⑥ 收尾：回合锁还占着先等；排着的话接着起了下一轮，上一轮不等它；读记录出错不抛、不记账，下一次再来；
// ⑦ 送到手机之前再核（botReplyStands）：看过了、Bot 删了就不送；任务的那些归 system-notify.ts；删 Bot 账一起清；
// ⑧ 多人模式下只推给主人，别人报的「看过了」也不算；
// ⑨ 时钟往回、往前跳：看过上一轮不盖住新的一轮，刚说完的不当过期，提问不归到更早的一轮上。
//
// 跑法（自带临时库）：npm -w server run test:bot-notify
import assert from "node:assert/strict";
import { createWriteStream, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ServerEvent, TaskNotifyKind } from "@navi/shared";
import { requireTmpDb, releaseTmpDb } from "./tmp-db.js";

const stage = mkdtempSync(join(tmpdir(), "navi-bot-notify-"));
process.env.NAVI_DB = join(stage, "navi.db");
process.env.NAVI_RUNS_DIR = join(stage, "runs");
process.env.NAVI_BOTS_DIR = join(stage, "bots");
requireTmpDb("test-bot-notify");

type Notice = Extract<ServerEvent, { type: "task.notify" }>;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const step = (text: string) => console.log(`✓ ${text}`);

let failure: unknown = null;
try {
  const { replyLead, replyRings } = await import("../src/bot/notify-rules.js");
  const { BotReplyNotifier, botReplyStands, deleteBotReplyNotices, noteRepliesSeen } = await import("../src/bot/notify.js");
  const { botWakeKinds } = await import("../src/bot/wake.js");
  const { db, ensureSchema } = await import("../src/db/index.js");
  const { botReplyNotices, botWakeItems, projects, scheduledMessages, sessions, sessionTurns, tasks } = await import("../src/db/schema.js");
  const { BOT_WAKE_ORIGIN, BOT_WAKE_PLACEHOLDER, botTaskRef } = await import("@navi/shared/bot");
  const { botWakeDeliveryText, botWakeTarget, stageBotWake } = await import("../src/bot/wake.js");
  const { appendSessionTrace, sessionTracePath, sessionTranscriptPath, writeTurn, writeTurnEnd } = await import("../src/transcript.js");
  const { claimTranscript, writeProse } = await import("../src/transcript-identity.js");
  const { createBot } = await import("../src/bot/store.js");
  const { botOfTask } = await import("../src/bot/registry.js");
  const { claimOwnTurn, releaseTurn } = await import("../src/turn-lock.js");
  const { makeEventFilter } = await import("../src/auth/event-filter.js");
  const { SINGLE_ACTOR } = await import("../src/auth/context.js");
  const { eq } = await import("drizzle-orm");

  // ── ① 正文 ───────────────────────────────────────────────────────────────
  {
    const lead = (text: string) => replyLead(text, (id) => id === "t1" ? "修登录页" : null);
    assert.equal(lead("**改好了**。一共动了 `login.tsx` 和 [样式](https://x.y/z)。还有第三句。"), "改好了。一共动了 login.tsx 和 样式。");
    assert.equal(lead("## 结论\n\n- [x] 登录页改好了\n- 注册页没动\n- 第三条"), "结论 登录页改好了");
    assert.equal(lead("进展如下：\n\n1. 登录页改好了\n2. 注册页没动"), "进展如下：登录页改好了 注册页没动", "「如下：」不算说完一句");
    assert.equal(lead(`${botTaskRef("t1")} 做完了，去看看。${botTaskRef("gone")}`), "「修登录页」 做完了，去看看。", "任务换成标题，没了的去掉");
    assert.equal(lead("> ~~旧的~~ *新的* __都__ snake_case_name 保留\n\n| 名字 | 状态 |\n|---|---|\n| a | b |"), "旧的 新的 都 snake_case_name 保留 名字 状态");
    assert.equal(lead("先看这段：\n```ts\nconst a = 1;\n```\n就这样。"), "先看这段：就这样。", "代码块不进通知");
    assert.equal(lead("```\nnpm run dev\n```"), "npm run dev", "整段只有代码就给代码");
    assert.equal(lead("3.5 版已经发了。\n---\n后面"), "3.5 版已经发了。 后面".replace("。 ", "。"));
    assert.ok(!lead("token 是 sk-abcdefghijklmnopqrstuvwxyz0123456789 你收好").includes("abcdefghijklmnop"), "密钥打码");
    const long = lead("很".repeat(400));
    assert.deepEqual([[...long].length, long.endsWith("…")], [140, true]);
    assert.equal([...lead("👨‍👩‍👧‍👦".repeat(100))].length <= 140, true);

    assert.equal(lead("The task is done. I changed `login.tsx` in v3.5. Third. Fourth."), "The task is done. I changed login.tsx in v3.5.", "英文句号也算一句");
    assert.equal(lead("See https://a.b/c.d first. He said \"ok.\" Third."), "See https://a.b/c.d first. He said \"ok.\"");

    const report = (...kinds: TaskNotifyKind[]) => ({ report: kinds });
    const rings = (inputs: Parameters<typeof replyRings>[0]["inputs"], said = "好了。", question: string | null = null, recap = true) => replyRings({ inputs, said, question, recap });
    assert.ok(rings(["user"]) && rings(["other"]) && rings([]) && rings([report("question")]) && rings([report("accept", "question")]));
    assert.ok(rings([report("accept"), "user"]), "用户插了话");
    assert.ok(rings([report("accept")], "", "选哪个"), "停下来提问，声明了也弹");
    for (const kind of ["accept", "verify_failed", "failed", "review_passed", "review_failed"] as const) {
      assert.ok(!rings([report(kind)]), `${kind}：声明了只是复述`);
      assert.ok(rings([report(kind)], "好了。", null, false), `${kind}：没声明就弹`);
    }
    assert.ok(!rings([report()]), "一批里的事都过去了");
    assert.ok(!rings(["user"], " \n") && !rings(["other"], ""), "没说话");
    step("正文和判据");
  }

  await ensureSchema();
  const at = (ms = 0) => new Date(Date.now() + ms).toISOString();
  mkdirSync(join(stage, "repo"), { recursive: true });
  await db.insert(projects).values({ id: "p1", name: "示范项目", repoPath: join(stage, "repo"), apiKeys: null, createdAt: at() } as never);
  await db.insert(tasks).values({ id: "t1", projectId: "p1", title: "修登录页", body: "", status: "done", doneSeq: 1, createdAt: at(), updatedAt: at() } as never);
  const bot = await createBot(SINGLE_ACTOR, { name: "小助手" });
  const other = await createBot(SINGLE_ACTOR, { name: "另一个" });

  // 一轮：走真的写法落正文和执行记录，再把回合行写上。
  type Part = { say: string } | { tool: string } | { user: string; clientKey?: string } | { system: string; schedule?: true; monitor?: true; skew?: number } | { aside: string };
  let clock = 0;
  const sessionOf = async (taskId: string) => {
    const id = `s-${taskId}`;
    await db.insert(sessions).values({ id, taskId, role: "single", agentType: "claude", executor: "claude", startedAt: at(), cliSessionId: "c" } as never).onConflictDoNothing();
    return id;
  };
  const turn = async (parts: Part[], { taskId = bot.taskId, outcome = "completed", ended = true, ago = 0 }: { taskId?: string; outcome?: string; ended?: boolean; ago?: number } = {}) => {
    const sessionId = await sessionOf(taskId);
    const startedAt = at(-ago - 200 + ++clock);
    const path = sessionTranscriptPath(taskId, sessionId);
    mkdirSync(dirname(path), { recursive: true });
    const out = createWriteStream(path, { flags: "a" });
    await claimTranscript(out, { taskId, sessionId, turnStartedAt: startedAt });
    for (const [index, part] of parts.entries()) {
      // 后面插进来的话记的是它到的那一刻；skew：那一刻电脑的时钟差了多少。
      const heardAt = "skew" in part ? at(part.skew) : index ? at() : startedAt;
      if ("say" in part) {
        writeProse(out, part.say);
        appendSessionTrace(taskId, sessionId, startedAt, { kind: "text", text: part.say });
      } else if ("tool" in part) appendSessionTrace(taskId, sessionId, startedAt, { kind: "tool", name: part.tool, detail: "{}" });
      else if ("user" in part) writeTurn(out, { t: "user", agent: "claude", text: part.user, ...(part.clientKey ? { clientKey: part.clientKey } : {}) }, heardAt);
      else if ("aside" in part) writeTurn(out, { t: "system", agent: "claude", text: part.aside, aside: true }, startedAt);
      else writeTurn(out, {
        t: "user", agent: "claude", text: part.system, by: "system",
        ...(part.schedule ? { botSchedule: { scheduleId: "s1", at: startedAt } } : {}),
        ...(part.monitor ? { monitorWake: { version: 1, events: [], omittedEvents: 0 } as never } : {}),
      }, heardAt);
    }
    writeTurnEnd(out, at());
    await new Promise<void>((resolve) => out.end(resolve));
    const id = `turn-${clock}`;
    const endedAt = ended ? at(-ago + clock) : null;
    await db.insert(sessionTurns).values({ id, sessionId, taskId, startedAt, endedAt, outcome: ended ? outcome : null } as never);
    return { id, endedAt };
  };

  const seen: Notice[] = [];
  const GRACE = 30;
  const notifier = new BotReplyNotifier((notice) => seen.push(notice), GRACE);
  const settle = async (who = notifier) => {
    await who.reconcile([bot.taskId, other.taskId]);
    await sleep(GRACE + 10);
    await who.reconcile([bot.taskId, other.taskId]);
    return seen.splice(0);
  };
  /** 对话页报「正文摆到了那一轮」，走真的接口。 */
  const { api } = await import("../src/routes.js");
  const { Hono } = await import("hono");
  const { authGate } = await import("../src/auth/middleware.js");
  const app = new Hono();
  app.use("*", authGate());
  app.route("/api", api);
  const request = (method: string, path: string, body?: unknown) => app.fetch(new Request(`http://127.0.0.1:4317/api${path}`, {
    method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}),
  }));
  const read = async (through: string, taskId = bot.taskId, event = `bot-seen:${through}`) => {
    const saved = await request("PUT", "/task-reads", { owner: "", reads: { [taskId]: { event, round: Date.parse(through) } } });
    assert.equal(saved.status, 200, await saved.text());
  };
  const bodies = async (parts: Part[], options: Parameters<typeof turn>[1] = {}) => {
    await turn(parts, options);
    return (await settle()).map((notice) => notice.body);
  };

  // ── ⑤ 升级 ───────────────────────────────────────────────────────────────
  {
    await turn([{ user: "以前的话" }, { say: "以前的回复。" }]);
    await turn([{ user: "更早的" }, { say: "更早的回复。" }], { taskId: other.taskId, ago: 86_400_000 });
    const running = await turn([{ user: "升级时在跑" }, { say: "升级那会儿还在说。" }], { ended: false });
    assert.deepEqual(await settle(), [], "没记底之前什么都不说");
    await notifier.baseline();
    assert.deepEqual(await settle(), [], "以前的回复不补弹");
    await db.update(sessionTurns).set({ endedAt: at(), outcome: "completed" }).where(eq(sessionTurns.id, running.id));
    assert.deepEqual((await settle()).map((notice) => notice.body), ["升级那会儿还在说。"], "启用时还在跑的那一轮，说完照弹");
    step("升级不补弹");
  }

  // ── ② 弹、④ 身份 ─────────────────────────────────────────────────────────
  {
    const { id } = await turn([{ user: "登录页怎么样了" }, { say: "我先看看任务列表。" }, { tool: "mcp__navi__list_tasks" },
      { say: `${botTaskRef("t1")} **改好了**。等你验收。细节在任务里。` }, { tool: "mcp__navi__remember" }]);
    const [notice, ...more] = await settle();
    assert.equal(more.length, 0);
    assert.deepEqual(notice, {
      type: "task.notify", taskId: bot.taskId, projectId: bot.projectId, ownerUserId: null, kind: "bot_reply", key: `${bot.taskId}:bot_reply:${id}`,
      title: "小助手", subtitle: "", body: "「修登录页」 改好了。等你验收。",
    }, "标题是 Bot 的名字，正文是最后那段话，不是开头的过程话");
    notifier.mark(bot.taskId);
    notifier.mark(bot.taskId);
    await sleep(GRACE * 3);
    assert.deepEqual(await settle(), [], "事件重复、重复对账不弹第二次");
    const restarted = new BotReplyNotifier((one) => seen.push(one), GRACE);
    await restarted.baseline();
    await restarted.full();
    assert.deepEqual(seen.splice(0), [], "重启不弹第二次");

    await turn([{ user: "很久以前" }, { say: "关机前很久说的。" }], { ago: 2 * 3_600_000 });
    await turn([{ user: "停机前说完的" }, { say: "停机前刚说完。" }]);
    const rebooted = new BotReplyNotifier((one) => seen.push(one), GRACE);
    await rebooted.full();
    assert.deepEqual((await settle(rebooted)).map((one) => one.body), ["停机前刚说完。"], "停机前没来得及说的，启动后补上；隔了一小时以上的不补");

    assert.deepEqual(await bodies([{ system: "【定时】每天 9 点\n要做的事：报进展", schedule: true }, { say: "今天有两条在跑。" }]), ["今天有两条在跑。"], "定时");
    assert.deepEqual(await bodies([{ system: "哨兵说构建完了", monitor: true }, { say: "构建过了。" }]), ["构建过了。"], "自己等的事有了结果");
    assert.deepEqual(await bodies([{ user: "在吗" }, { say: "说到一半" }], { outcome: "failed" }), ["说到一半"], "没说完就失败，说了话的");
    assert.deepEqual(await bodies([{ user: "第一句" }, { say: "第一段。" }, { tool: "Read" }, { user: "插一句" }, { say: "第二段。" }]), ["第二段。"], "插进来的话");
    await db.update(tasks).set({ question: "用方案 **A** 还是 B？" }).where(eq(tasks.id, bot.taskId));
    assert.deepEqual(await bodies([{ system: "【定时】", schedule: true }, { tool: "mcp__navi__ask_question" }]), ["用方案 A 还是 B？"], "停下来提问：没说话也弹，正文是那一问");
    await db.update(tasks).set({ question: null }).where(eq(tasks.id, bot.taskId));
    step("该弹的都弹，同一轮只弹一次");
  }

  // ── 回报：用真的排法和展开出来的正文 ─────────────────────────────────────
  const wakeText = async (...kinds: TaskNotifyKind[]) => {
    const view = {
      task: { ...(await db.select().from(tasks).where(eq(tasks.id, "t1")))[0]!, dispatchedBy: bot.taskId }, projectName: "示范项目", ownerUserId: null, teamWorker: false,
      turn: kinds.includes("question") ? { kind: "question", generation: "q1", items: [{ question: "用哪个颜色？", options: ["红", "蓝"] }] } : null,
    } as never;
    const target = (await botWakeTarget(view))!;
    await db.delete(botWakeItems);
    await db.delete(scheduledMessages);
    const items = [];
    for (const kind of kinds) {
      await db.transaction((tx) => stageBotWake(tx, view, { kind, body: "等你验收" }, `x:${kind}`, target));
      items.push(kind);
    }
    const rows = await db.select().from(botWakeItems);
    assert.equal(rows.length, items.length);
    // 展开那一步会核每件事还在不在（test-bot-dispatch.ts 管那一半），这里只要它写出来的样子：表头、表尾借一条空的。
    const empty = (await botWakeDeliveryText({ id: "none", taskId: bot.taskId, origin: BOT_WAKE_ORIGIN }, new Set()))!;
    const [head, , ...rest] = empty.split("\n");
    return [head, ...rows.map((row) => row.line), ...rest].join("\n");
  };
  const RECAP = { tool: "mcp__navi__recap_only" };
  {
    assert.deepEqual(botWakeKinds(await wakeText("accept", "verify_failed", "failed", "question", "review_failed")),
      ["accept", "verify_failed", "failed", "question", "review_passed"], "五种行首各认各的（审查结论不分通过没通过）");
    assert.equal(botWakeKinds(BOT_WAKE_PLACEHOLDER), null);
    assert.equal(botWakeKinds("随便一句"), null);
    for (const [kind, line] of [["accept", "「修登录页」做完了，去验收吧。"], ["failed", "「修登录页」失败了，我重派了一次。"],
      ["verify_failed", "验证没过，去看看报告。"], ["review_failed", "审查没通过，报告在任务里。"], ["review_passed", "审查过了。"]] as const) {
      assert.deepEqual(await bodies([{ system: await wakeText(kind) }, { tool: "Read" }, RECAP, { say: line }]), [], `${kind}：任务那条已经弹过，复述不再弹`);
    }
    assert.deepEqual(await bodies([{ system: await wakeText("accept") }, { say: "做完了。" }, { tool: "navi/recap_only" }]), [], "说完才声明、codex 的写法");
    for (const line of ["做完了。要我顺手派一条补测试的吗？", "那条任务完成了。请确认是否继续部署。", "任务失败了，需要您提供新的访问凭证才能继续。", "The task is complete. Please confirm before I continue."]) {
      assert.deepEqual(await bodies([{ system: await wakeText("accept") }, { say: line }]), [line], `没声明只是复述：${line}`);
    }
    assert.deepEqual(await bodies([{ system: await wakeText("accept") }, RECAP, { say: "第一条做完了。" }, { system: await wakeText("failed") }, { tool: "mcp__navi__get_task" }, { say: "第二条要你给个新的访问凭证。" }]),
      ["第二条要你给个新的访问凭证。"], "声明之后又来了一批，那份声明不算");
    assert.deepEqual(await bodies([{ system: await wakeText("accept") }, RECAP, { say: "第一条做完了。" }, { system: await wakeText("failed"), skew: -3_600_000 }, { tool: "mcp__navi__get_task" }, { say: "时钟拨回去了，第二条还是要你给凭证。" }]),
      ["时钟拨回去了，第二条还是要你给凭证。"], "后来那批记的时刻更早，也照样是后来的");
    assert.deepEqual(await bodies([{ system: await wakeText("accept"), skew: 3_600_000 }, RECAP, { say: "做完了。" }]), [], "声明记的时刻比回报早，也照样算数");
    for (const [what, pathOf] of [["执行记录", sessionTracePath], ["正文", sessionTranscriptPath]] as const) {
      await turn([{ system: await wakeText("accept") }, RECAP, { say: `${what}缺号。` }]);
      const path = pathOf(bot.taskId, await sessionOf(bot.taskId));
      writeFileSync(path, readFileSync(path, "utf8").replace(/"seq":\d+,/g, ""));
      assert.deepEqual((await settle()).map((notice) => notice.body), [`${what}缺号。`], `${what}缺号，分不出先后：照弹`);
    }
    assert.deepEqual(await bodies([{ system: await wakeText("question") }, { say: "「修登录页」问你：用红色还是蓝色" }]), ["「修登录页」问你：用红色还是蓝色"], "任务提问转来问用户");
    assert.deepEqual(await bodies([{ system: await wakeText("question") }, { say: "它问颜色，我按你说过的答了蓝色。" }]), ["它问颜色，我按你说过的答了蓝色。"], "代答");
    assert.deepEqual(await bodies([{ system: await wakeText("accept", "question") }, RECAP, { say: "一条完成，一条在等你。" }]), ["一条完成，一条在等你。"], "一批里夹着提问");
    assert.deepEqual(await bodies([{ system: await wakeText("accept") }, { user: "顺便问下进度" }, RECAP, { say: "都完成了。" }]), ["都完成了。"], "回报那一轮里用户插了话");
    step("任务回报：只复述的不弹，有问用户的弹");
  }

  // ── ③ 不弹 ───────────────────────────────────────────────────────────────
  {
    assert.deepEqual(await bodies([{ system: "【定时】", schedule: true }, { tool: "Read" }]), [], "没说话");
    assert.deepEqual(await bodies([{ user: "停" }, { say: "说了一半" }], { outcome: "stopped" }), [], "用户停下的");
    const path = sessionTranscriptPath(bot.taskId, await sessionOf(bot.taskId));
    const compact = createWriteStream(path, { flags: "a" });
    writeTurn(compact, { t: "system", agent: "claude", text: "已压缩上下文", aside: true }, at());
    await new Promise<void>((resolve) => compact.end(resolve));
    assert.deepEqual(await settle(), [], "压缩、清空只在记录里留一条线，不开回合");

    const before = await turn([{ user: "一" }, { say: "第一条。" }]);
    await read(before.endedAt!);
    assert.deepEqual(await settle(), [], "已经在别处看过这一轮");
    const second = await turn([{ user: "二" }, { say: "第二条。" }]);
    await turn([{ user: "二点五" }, { say: "第三条。" }]);
    await read(second.endedAt!);
    assert.deepEqual((await settle()).map((notice) => notice.body), ["第三条。"], "页面只摆到第二条：之后那条照弹");
    await turn([{ user: "四" }, { say: "第四条。" }]);
    await read((await turn([{ user: "五" }, { say: "第五条。" }])).endedAt!);
    assert.deepEqual(await settle(), [], "看到了最后一条，前面的也算看过");
    const vague = await turn([{ user: "六" }, { say: "第六条。" }]);
    await read(vague.endedAt!, bot.taskId, `${vague.endedAt} 别的写法`);
    assert.deepEqual((await settle()).map((notice) => notice.body), ["第六条。"], "认不出看的是哪一轮：照弹");

    const { parseSessionSpans } = await import("@navi/shared/session-output");
    await turn([{ user: "三" }, { say: "要删的。" }]);
    const text = readFileSync(path, "utf8");
    const span = parseSessionSpans(text).findLast((one) => one.seg.kind === "agent")!;
    const lines = text.split("\n");
    lines.splice(span.first, span.last - span.first + 1, `\x1e${JSON.stringify({ t: "agent", deleted: true, seq: span.seg.seq, turnStartedAt: span.seg.turnStartedAt })}`);
    writeFileSync(path, lines.join("\n"));
    assert.deepEqual(await settle(), [], "那句回复删掉了");
    step("不该弹的都不弹");
  }

  // ── ⑥ 收尾 ───────────────────────────────────────────────────────────────
  {
    const lock = claimOwnTurn(bot.taskId)!;
    const first = await turn([{ user: "占着锁" }, { say: "还在收尾。" }]);
    assert.deepEqual(await settle(), [], "回合锁还占着，先等");
    const next = await turn([{ user: "排着的下一句" }, { say: "下一轮。" }], { ended: false });
    assert.deepEqual((await settle()).map((notice) => notice.key), [`${bot.taskId}:bot_reply:${first.id}`], "下一轮已经开了：上一轮不等它");
    await db.update(sessionTurns).set({ endedAt: at(), outcome: "completed" }).where(eq(sessionTurns.id, next.id));
    notifier.mark(bot.taskId);
    await sleep(GRACE * 4);
    assert.deepEqual(seen.splice(0), []);
    releaseTurn(bot.taskId, lock);
    await sleep(GRACE * 4);
    assert.deepEqual(seen.splice(0).map((notice) => notice.body), ["下一轮。"], "锁放开自己再看一眼");

    const broken = await turn([{ user: "读不出来" }, { say: "先坏后好。" }], { taskId: other.taskId });
    const path = sessionTranscriptPath(other.taskId, await sessionOf(other.taskId));
    const { renameSync } = await import("node:fs");
    renameSync(path, `${path}.bak`);
    mkdirSync(path);
    assert.deepEqual(await settle(), [], "读记录出错：不抛");
    assert.equal((await db.select().from(botReplyNotices).where(eq(botReplyNotices.turnId, broken.id))).length, 0, "也不记账");
    rmSync(path, { recursive: true });
    renameSync(`${path}.bak`, path);
    assert.deepEqual((await settle()).map((notice) => [notice.title, notice.body]), [["另一个", "先坏后好。"]], "下一次再来");
    step("等收尾、出错重来");
  }

  // ── ⑦ 送到手机之前再核 ───────────────────────────────────────────────────
  {
    const last = await turn([{ user: "再核" }, { say: "再核一遍。" }], { taskId: other.taskId });
    await settle();
    const entry = `bot_reply:${last.id}`;
    assert.equal(await botReplyStands(other.taskId, entry), true);
    assert.equal(await botReplyStands(bot.taskId, entry), false, "别的 Bot 的回合");
    assert.equal(await botReplyStands("t1", "turn:done#1"), null, "任务的那些归 system-notify.ts");
    await read(last.endedAt!, other.taskId);
    assert.equal(await botReplyStands(other.taskId, entry), false, "送之前在别处看过了");
    const unread = await turn([{ user: "没看过的" }, { say: "没看过。" }], { taskId: other.taskId });
    await settle();
    assert.equal(await botReplyStands(other.taskId, `bot_reply:${unread.id}`), true);
    const deleted = await request("DELETE", `/bots/${other.id}`);
    assert.equal(deleted.status, 200, await deleted.text());
    assert.equal(await botOfTask(other.taskId), null);
    assert.equal(await botReplyStands(other.taskId, `bot_reply:${unread.id}`), false, "Bot 删了");
    assert.equal((await db.select().from(botReplyNotices).where(eq(botReplyNotices.taskId, other.taskId))).length, 0, "账一起清");
    await deleteBotReplyNotices(bot.taskId);
    step("送之前再核；删 Bot 清账");
  }

  // ── ⑨ 时钟跳 ─────────────────────────────────────────────────────────────
  {
    const HOUR = 3_600_000;
    const ahead = await turn([{ user: "时钟快着" }, { say: "快了两小时那会儿说的。" }], { ago: -2 * HOUR });
    await read(ahead.endedAt!);
    assert.deepEqual(await bodies([{ system: await wakeText("failed") }, { say: "第二条要你给个新的访问凭证。" }]), ["第二条要你给个新的访问凭证。"], "时钟拨回来：看过上一轮，盖不住新的这一轮");
    await read((await turn([{ user: "拨回来以后" }, { say: "拨回来以后看过的。" }])).endedAt!);
    assert.deepEqual(await settle(), [], "拨回来以后看过的照样算看过");
    for (const ago of [5 * HOUR, -5 * HOUR]) {
      assert.deepEqual(await bodies([{ user: "刚说完" }, { say: "刚说完，时钟就跳了。" }], { ago }), ["刚说完，时钟就跳了。"], "开着的时候说完的，时刻差多少都不当过期");
    }
    await turn([{ user: "先说的" }, { say: "先说的这句。" }], { ago: -HOUR });
    await db.update(tasks).set({ question: "后来问的这句？" }).where(eq(tasks.id, bot.taskId));
    assert.deepEqual(await bodies([{ user: "后来的" }, { tool: "mcp__navi__ask_question" }]), ["先说的这句。", "后来问的这句？"], "提问归后开的那一轮，先后也照它");
    await db.update(tasks).set({ question: null }).where(eq(tasks.id, bot.taskId));
    step("时钟往回、往前跳都不漏");
  }

  // ── ⑧ 只推给主人 ─────────────────────────────────────────────────────────
  {
    const notice: ServerEvent = {
      type: "task.notify", taskId: bot.taskId, projectId: bot.projectId, ownerUserId: "u-owner", kind: "bot_reply", key: "k", title: "小助手", subtitle: "", body: "x",
    };
    const { bots, users } = await import("../src/db/schema.js");
    const { invalidateBotIndex } = await import("../src/bot/registry.js");
    const { writeSystemSetting } = await import("../src/app-settings.js");
    const { invalidateInstanceConfig } = await import("../src/auth/mode.js");
    for (const [id, role] of [["u-owner", "member"], ["u-other", "member"], ["u-admin", "admin"]]) {
      await db.insert(users).values({ id, name: id, role, dirName: id, status: "active", createdAt: at(), updatedAt: at() } as never);
    }
    await writeSystemSetting("instanceMode", "multi");
    invalidateInstanceConfig();
    await db.update(bots).set({ ownerUserId: "u-owner" });
    await db.update(projects).set({ ownerUserId: "u-owner" }).where(eq(projects.id, bot.projectId));
    await invalidateBotIndex();
    const passes = async (userId: string, role: string) => {
      const filter = makeEventFilter({ kind: "user", userId, role, name: userId } as never);
      await filter.refresh();
      filter.stop();
      return filter.allow(notice);
    };
    assert.deepEqual([await passes("u-owner", "member"), await passes("u-other", "member"), await passes("u-admin", "admin")], [true, false, false]);
    const mine = await turn([{ user: "只有主人看过才算" }, { say: "只有主人看过才算。" }]);
    await settle();
    const standing = async (owner: string) => {
      await noteRepliesSeen(owner, bot.taskId, `bot-seen:${mine.endedAt}`);
      return botReplyStands(bot.taskId, `bot_reply:${mine.id}`);
    };
    assert.deepEqual([await standing("u-admin"), await standing("u-owner")], [true, false], "别人看过不算");
    step("多人模式只推给主人");
  }
  console.log("ALL BOT NOTIFY TESTS PASSED");
} catch (error) {
  failure = error;
} finally {
  await releaseTmpDb?.();
  rmSync(stage, { recursive: true, force: true });
}
if (failure) {
  console.error(failure);
  process.exit(1);
}
process.exit(0);
