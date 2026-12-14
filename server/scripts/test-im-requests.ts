// 回给一次请求的业务内容（scope.ts requestScope）：命令回执、确认卡、/todo 清单、Bot 回复都按消息进来那一刻的
// 绑定实例盖，不按办完时的现状；正文列着的资源（/tasks 的项目）出口逐个现核。核不过
// 不发原文，换成一句固定说明（卡片也换成文字）。
//
// 钉住的几件事（多人模式，同一个飞书账号先绑 alice、办着的时候换绑给 bob）：
// ① /tasks 项目选单：取完列表、发出去之前换绑 —— 一个项目名都不发；什么都没变照发；
// ② /tasks 项目选单：取完列表之后被移出了其中一个项目（没换绑）—— 选单不发；
// ③ /tasks 名字：取完列表之后换绑 —— 任务列表不发；没换绑照常列；
//    选单：发卡之后换绑再点 —— 不翻，让他重发；发卡之后被移出了那个项目再点 —— 翻不出来；
// ④ /new 表单、/stop 确认卡、/todo 清单：办着的时候换绑 —— 原文不发，只发固定说明（bob 也看得见那个项目）；
// ⑤ Bot 回复：Bot 还在、他还看得见它照发；发出去之前换绑 / 盖的是看不见这个 Bot 的人 / Bot 删了 —— 回复不发；
//    没记来源、来源是旧版本那种（没有 request）的不按此刻的绑定补，只发固定说明；
// ⑥ 旧版本落库、升级后还排着的发件行：没记列出的项目 / 卡、没记是哪一次请求（确认卡、挂着任务的回执）、
//    已经去掉的助手房间回复 —— 缺了什么就当认不出什么，原文不发、只发固定说明，不当成「没有」放行。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireTmpDb, releaseTmpDb } from "./tmp-db.js";

const stage = mkdtempSync(join(tmpdir(), "navi-im-requests-"));
process.env.NAVI_DB = join(stage, "ash.db");
process.env.NAVI_RUNS_DIR = join(stage, "runs");
process.env.NAVI_BOTS_DIR = join(stage, "bots");
requireTmpDb("test-im-requests");

let failure: unknown = null;
try {
  const { db, ensureSchema } = await import("../src/db/index.js");
  const { projects, tasks } = await import("../src/db/schema.js");
  const { imBindings, imInbound, imOutbox } = await import("../src/db/schema-im.js");
  const { nanoid } = await import("nanoid");
  const { eq } = await import("drizzle-orm");
  const mode = await import("../src/auth/mode.js");
  const store = await import("../src/auth/store.js");
  const visibility = await import("../src/auth/visibility.js");
  const { bindingOf, unbindOwner } = await import("../src/im/binding.js");
  const { originOf, requestScope } = await import("../src/im/scope.js");
  const { APP, OWNER, FakeFeishu, buildApp, assemble, buttonsOf, contentOf, textOf, makeBot, dropBot, writeBotTurn } = await import("./im-fixture.js");

  await ensureSchema();
  const at = new Date().toISOString();
  const root = join(stage, "root");
  for (const dir of ["alice/pa", "bob/pq"]) mkdirSync(join(root, dir), { recursive: true });
  await mode.setInstanceMode("multi", root);
  const alice = await store.createUser({ name: "alice", role: "member", dirName: "alice", gitName: "A", gitEmail: "a@x", createdBy: null });
  const bob = await store.createUser({ name: "bob", role: "member", dirName: "bob", gitName: "B", gitEmail: "b@x", createdBy: alice.id });
  for (const user of [alice, bob]) await store.updateUser(user.id, { status: "active" });
  // pa 只有 alice 看得见；pq 两个人都看得见。
  await db.insert(projects).values([
    { id: "pa", name: "Alice 内部客户甲收购计划", repoPath: join(root, "alice", "pa"), apiKeys: null, createdAt: at, ownerUserId: alice.id },
    { id: "pq", name: "共享项目", repoPath: join(root, "bob", "pq"), apiKeys: null, createdAt: at, ownerUserId: bob.id },
  ] as never);
  const join_ = (projectId: string, userId: string) => visibility.addProjectMember({ projectId, userId, role: "member", addedBy: alice.id });
  await join_("pa", alice.id);
  await join_("pq", alice.id);
  await join_("pq", bob.id);
  await db.insert(tasks).values({
    id: "tq", projectId: "pq", title: "共享任务 Q", body: "", status: "paused", question: "要继续吗？",
    questionOptions: JSON.stringify(["要"]), createdAt: at, updatedAt: at, ownerUserId: alice.id,
  } as never);

  const app = buildApp();
  const fake = new FakeFeishu();
  const im = await assemble(app, fake);
  const dest = { receiveType: "open_id" as const, receiveId: OWNER, recipientOpenId: OWNER };
  const sentText = () => fake.sends().map((call) => JSON.stringify(contentOf(call))).join("\n");
  const repliesTo = (messageId: string) => fake.sends().filter((call) => call.path.includes(`/messages/${messageId}/reply`))
    .map((call) => JSON.stringify(contentOf(call))).join("\n");
  const WITHHELD = /这次操作的结果不在飞书里显示了（([^）]+)），请到 Navi 网页查看。/;

  let generation = 0;
  /** 同一个飞书账号绑给 userId（每次都是新的一次绑定）。 */
  const bindTo = async (userId: string) => {
    await unbindOwner(alice.id);
    await unbindOwner(bob.id);
    await db.insert(imBindings).values({
      channel: "feishu", appId: APP, openId: OWNER, userId, boundAt: new Date(Date.now() + ++generation * 1_000).toISOString(),
    });
  };

  // 以他的身份读接口：读完、回到命令里之前停一下（读到的是 alice 那一次的数据）。
  let stall: { path: RegExp; reached: () => void; opened: Promise<void> } | null = null;
  const realGet = im.navi.get.bind(im.navi);
  im.navi.get = (async (who: never, path: `/api/${string}`) => {
    const result = await realGet(who, path);
    const held = stall;
    if (held?.path.test(path)) {
      stall = null;
      held.reached();
      await held.opened;
    }
    return result;
  }) as typeof im.navi.get;
  /** run 读到 path、停在那里时做 change，再放行。 */
  const during = async <T>(path: RegExp, run: () => Promise<T>, change: () => Promise<unknown>): Promise<T> => {
    let reached!: () => void;
    let release!: () => void;
    const arrived = new Promise<void>((resolve) => { reached = resolve; });
    stall = { path, reached, opened: new Promise<void>((resolve) => { release = resolve; }) };
    const pending = run();
    await arrived;
    await change();
    release();
    return pending;
  };
  const PROJECTS = /^\/api\/projects$/;

  // ── ① /tasks 项目选单：办着的时候换绑 ──────────────────────────────────────
  {
    await bindTo(alice.id);
    fake.reset();
    const kept = await during(PROJECTS, () => im.say({ text: "/tasks" }), async () => {});
    await im.settle();
    assert.match(repliesTo(kept), /Alice 内部客户甲收购计划/, "什么都没变：清单照发");
    assert.match(repliesTo(kept), /共享项目/);

    fake.reset();
    const switched = await during(PROJECTS, () => im.say({ text: "/tasks" }), () => bindTo(bob.id));
    await im.settle();
    assert.doesNotMatch(sentText(), /内部客户甲|共享项目/, "换绑给了 bob：alice 的项目清单一个字不发");
    assert.equal(WITHHELD.exec(repliesTo(switched))?.[1], "收件人已解绑或换了绑定", "只回一句固定说明");
  }

  // ── ② /tasks 项目选单：取完列表之后被移出了其中一个项目 ───────────────────
  {
    await bindTo(alice.id);
    fake.reset();
    const revoked = await during(PROJECTS, () => im.say({ text: "/tasks" }), () => visibility.removeProjectMember("pq", alice.id));
    await im.settle();
    assert.doesNotMatch(sentText(), /共享项目/, "列着的项目看不到了：清单不发");
    assert.equal(WITHHELD.exec(repliesTo(revoked))?.[1], "列出的某个项目已看不到了");
    await join_("pq", alice.id);
  }

  // ── ③ /tasks 名字：取完列表之后换绑；/tasks 卡：发卡之后换绑、被移出项目再点 ──
  {
    await bindTo(alice.id);
    fake.reset();
    const switched = await during(PROJECTS, () => im.say({ text: "/tasks 共享项目" }), () => bindTo(bob.id));
    await im.settle();
    assert.doesNotMatch(sentText(), /共享任务 Q/, "换绑给了 bob：替 alice 列的任务一条不发");
    assert.equal(WITHHELD.exec(repliesTo(switched))?.[1], "收件人已解绑或换了绑定");

    await bindTo(alice.id);
    fake.reset();
    const listed = await im.say({ text: "/tasks 共享项目" });
    await im.settle();
    assert.match(repliesTo(listed), /共享任务 Q/, "没换绑：照常列");

    const pickerFor = async () => {
      fake.reset();
      const message = await im.say({ text: "/tasks" });
      await im.settle();
      const reply = fake.sends().find((call) => call.path.includes(`/messages/${message}/reply`))!;
      return buttonsOf(contentOf(reply)).find((button) => button.text === "共享项目")!.value!;
    };
    await bindTo(alice.id);
    const stale = await pickerFor();
    await bindTo(bob.id);
    const voided = await im.click(OWNER, stale);
    assert.equal(voided.toast?.type, "warning", JSON.stringify(voided));
    assert.match(voided.toast?.content ?? "", /换绑定之前发的/);
    assert.doesNotMatch(JSON.stringify(voided), /共享任务 Q/, "选单发给 alice 那一次：换绑之后点，不替 bob 翻");

    await bindTo(alice.id);
    const revoked = await pickerFor();
    assert.match(textOf((await im.click(OWNER, revoked)).card?.data), /共享任务 Q/, "看得到：点开就是任务列表");
    await visibility.removeProjectMember("pq", alice.id);
    const refused = await im.click(OWNER, revoked);
    assert.equal(refused.toast?.type, "warning", JSON.stringify(refused));
    assert.doesNotMatch(JSON.stringify(refused), /共享任务 Q/, "发卡之后被移出了那个项目：翻不出来");
    await join_("pq", alice.id);
  }

  // ── ④ /new 表单、/stop 确认卡、/todo 清单：办着的时候换绑 ─────────────────────
  {
    await bindTo(alice.id);
    await im.reconciler.run(() => im.reconciler.reconcile(["tq"]));
    await im.settle();
    const card = (await db.select().from(imOutbox).where(eq(imOutbox.taskId, "tq"))).find((row) => row.state === "sent");
    assert.ok(card?.messageId, "tq 的提问卡发给了 alice");

    fake.reset();
    const created = await during(PROJECTS, () => im.say({ text: "/new PRIVATE-NEW-TITLE\nPRIVATE-NEW-BODY" }), () => bindTo(bob.id));
    await im.settle();
    assert.doesNotMatch(sentText(), /PRIVATE-NEW/, "/new：替 alice 填好的表单不发给 bob");
    assert.equal(WITHHELD.exec(repliesTo(created))?.[1], "收件人已解绑或换了绑定", "/new：卡片换成固定说明");
    const confirm = (await db.select().from(imOutbox).where(eq(imOutbox.replyTo, created))).at(0)!;
    assert.equal(confirm.msgType, "text", "换成的是一句文字");
    assert.doesNotMatch(confirm.content, /PRIVATE-NEW/, "库里那份也换掉了");

    await bindTo(alice.id);
    fake.reset();
    const stopped = await during(/^\/api\/tasks\/tq$/, () => im.say({ text: "/stop", parentId: card!.messageId! }), () => bindTo(bob.id));
    await im.settle();
    assert.doesNotMatch(repliesTo(stopped), /共享任务 Q/, "/stop：替 alice 出的确认卡不发给 bob");
    assert.equal(WITHHELD.exec(repliesTo(stopped))?.[1], "收件人已解绑或换了绑定");

    // /todo 不读接口：消息进来时是 alice，办之前换绑给 bob。
    await bindTo(alice.id);
    const binding = (await bindingOf(APP, OWNER))!;
    const ctx = {
      messageId: "om_todo", principal: { channel: "feishu" as const, appId: APP, openId: OWNER },
      binding, dest, card: null, origin: originOf(dest, binding),
    };
    await bindTo(bob.id);
    fake.reset();
    await im.commands.run(ctx, "todo", "");
    await im.settle();
    assert.doesNotMatch(repliesTo("om_todo"), /共享任务 Q/, "/todo：alice 的清单不发给 bob");
    assert.equal(WITHHELD.exec(repliesTo("om_todo"))?.[1], "收件人已解绑或换了绑定");
  }

  // ── ⑤ Bot 的回复 ─────────────────────────────────────────────────────────
  {
    await bindTo(alice.id);
    const aliceKey = await store.resetUserKey(alice.id);
    const bot = await makeBot(app, "alice 的 Bot", { authorization: `Bearer ${aliceKey}` });
    const since = new Date(Date.now() - 60_000).toISOString();
    /** Bot 对第 n 句已经答完（会话记录里一问一答），在等回复的那一行按 scope 盖（null = 没记来源）。 */
    const answered = async (n: number, scope: string | null) => {
      const turn = new Date(Date.now() - 30_000 + n * 100).toISOString();
      await writeBotTurn(bot.taskId, `s-bot-${n}`, turn, [{ user: `问 ${n} 号`, at: turn, key: `feishu:msg:om_bot${n}` }, { agent: `BOT-ANSWER-${n}` }, { end: turn }]);
      await db.insert(imInbound).values({
        id: `msg:om_bot${n}`, channel: "feishu", appId: APP, openId: OWNER, chatId: "oc_p2p", chatType: "p2p", kind: "bot",
        taskId: bot.taskId, state: "sent", detail: JSON.stringify({ at: since, key: `feishu:msg:om_bot${n}` }),
        scope, createdAt: since, updatedAt: since,
      } as never);
    };
    const botScope = async () => JSON.stringify(requestScope(originOf(dest, (await bindingOf(APP, OWNER))!), { kind: "bot", botId: bot.id }));

    await answered(1, await botScope());
    fake.reset();
    await im.relay.poll();
    await im.settle();
    assert.match(repliesTo("om_bot1"), /BOT-ANSWER-1/, "还是那次绑定、看得见自己的 Bot：回复照发");

    // 回复入队之后、发出去之前换绑给了 bob：不发。
    await answered(2, await botScope());
    im.sender.stop();
    await im.relay.poll();
    await bindTo(bob.id);
    fake.reset();
    im.sender.start();
    await im.settle();
    assert.doesNotMatch(sentText(), /BOT-ANSWER-2/, "换绑了：alice 的 Bot 回复不发给 bob");
    assert.equal(WITHHELD.exec(repliesTo("om_bot2"))?.[1], "收件人已解绑或换了绑定");

    // 盖的就是 bob 这一次绑定，Bot 却是 alice 的（Bot 私有）：看不见就不发。
    await answered(3, await botScope());
    fake.reset();
    await im.relay.poll();
    await im.settle();
    assert.doesNotMatch(sentText(), /BOT-ANSWER-3/, "看不见这个 Bot 的人：回复不发");
    assert.equal(WITHHELD.exec(repliesTo("om_bot3"))?.[1], "看不到这个 Bot 了");

    // 没记来源 / 旧版本那种来源（办完才盖、没有 request）：不按此刻的绑定补一份照发。
    await bindTo(alice.id);
    const bound = (await bindingOf(APP, OWNER))!.boundAt;
    await answered(4, null);
    await answered(5, JSON.stringify({ kind: "bot", botId: bot.id, bound }));
    fake.reset();
    await im.relay.poll();
    await im.settle();
    assert.doesNotMatch(sentText(), /BOT-ANSWER-4|BOT-ANSWER-5/, "认不出是哪一次请求：回复不发");
    assert.equal(WITHHELD.exec(repliesTo("om_bot4"))?.[1], "旧版本入队，没记下是哪一次请求");
    assert.equal(WITHHELD.exec(repliesTo("om_bot5"))?.[1], "旧版本入队，没记下是哪一次请求");

    // 回复入队之后、发出去之前 Bot 删了：不发。
    await answered(6, await botScope());
    im.sender.stop();
    await im.relay.poll();
    await dropBot(app, bot.id, { authorization: `Bearer ${aliceKey}` });
    fake.reset();
    im.sender.start();
    await im.settle();
    assert.doesNotMatch(sentText(), /BOT-ANSWER-6/, "Bot 删了：回复不发");
    assert.equal(WITHHELD.exec(repliesTo("om_bot6"))?.[1], "Bot 已删除");
  }

  // ── ⑥ 旧版本落库、升级后还排着的发件行 ─────────────────────────────────
  {
    await bindTo(alice.id);
    const binding = (await bindingOf(APP, OWNER))!;
    const origin = originOf(dest, binding);
    const bound = binding.boundAt;
    const by = origin.by;
    fake.reset();
    im.sender.stop();
    /** 照旧版本的样子排一句回执。 */
    const queue = (messageId: string, text: string, scope: unknown) =>
      im.commands.say({ messageId, dest }, text, scope as never);
    // 升级前积压的助手房间回复（房间已经去掉了）：旧版本办完才盖的、新一点的版本按请求盖的，都认不出。
    await queue("om_legacy_room", "之前查询的结果\n· PRIVATE-LEGACY-ROOM", { kind: "room", roomId: "room-a", projectId: null, bound });
    await queue("om_bare_room", "PRIVATE-BARE-ROOM", { kind: "room", roomId: "room-a", projectId: null, taskIds: [], bound, by, request: true });
    await queue("om_legacy_bot", "PRIVATE-LEGACY-BOT", { kind: "bot", botId: "bot-x", bound });
    await queue("om_bare_projects", "PRIVATE-BARE-PROJECTS", { kind: "projects", bound, by, request: true });
    await queue("om_bare_digest", "PRIVATE-BARE-DIGEST", { kind: "digest", bound, by, request: true });
    await queue("om_bare_reply", "PRIVATE-BARE-REPLY", { kind: "reply", bound, by, request: true });
    // 旧版本的 /stop 确认卡：按任务记、办完才盖的实例，没有 request（当成订阅者通知就不认实例了）。
    await im.reconciler.run(() => im.reconciler.insert({
      dest, taskId: null, kind: "confirm", subject: "om_legacy_confirm", replyTo: "om_legacy_confirm",
      content: JSON.stringify({ elements: [{ tag: "markdown", content: "停掉「共享任务 Q」？PRIVATE-LEGACY-CONFIRM" }] }),
      scope: { kind: "task", taskId: "tq", bound } as never,
    }));
    // 种类不是回执、来源却是只该由 requestScope 写的那几种：照样当旧版本办完才盖的。
    await im.reconciler.run(() => im.reconciler.insert({
      dest, taskId: null, kind: "notice", subject: "legacy:project", msgType: "text",
      content: JSON.stringify({ text: "PRIVATE-LEGACY-PROJECT" }), scope: { kind: "project", projectId: "pq", bound } as never,
    }));
    // 更早的版本：scope 列还没有，挂着任务的回执（taskId 只管回复路由）。
    await db.insert(imOutbox).values({
      id: nanoid(20), channel: "feishu", appId: APP, receiveType: "open_id", receiveId: OWNER, recipientOpenId: OWNER, taskId: "tq",
      kind: "reply", subject: "r:om_legacy_bare", msgType: "text", content: JSON.stringify({ text: "没答上：PRIVATE-LEGACY-NOSCOPE" }),
      replyTo: "om_legacy_bare", state: "pending", createdAt: at, updatedAt: at,
    } as never);
    // 飞书群已经不接了：旧版本积压的群消息，回执、系统通知都不发 —— 连「结果不在飞书里显示」那句固定说明也不往群里发。
    const groupRow = (replyTo: string | null, scope: unknown) => db.insert(imOutbox).values({
      id: nanoid(20), channel: "feishu", appId: APP, receiveType: "chat_id", receiveId: "oc_old_group", recipientOpenId: null, taskId: null,
      kind: replyTo ? "reply" : "notice", subject: `group:${replyTo ?? "notice"}`, msgType: "text", content: JSON.stringify({ text: "PRIVATE-GROUP" }),
      replyTo, scope: JSON.stringify(scope), state: "pending", createdAt: at, updatedAt: at,
    } as never);
    await groupRow("om_group_req", requestScope(origin, { kind: "reply", projectId: "pq" }));
    await groupRow(null, { kind: "system" });
    im.sender.start();
    await im.settle();
    assert.equal(repliesTo("om_group_req"), "", "群里的回执：固定说明也不发");
    assert.equal(fake.sends().filter((call) => call.path.includes("receive_id_type=chat_id")).length, 0, "群里一条都不发");
    assert.doesNotMatch(sentText(), /PRIVATE-/, "旧版本落库的发件行：原文一条都不发");
    for (const [messageId, why] of [
      ["om_legacy_room", "旧版本入队，没记下是哪一次请求"],
      ["om_bare_room", "认不出的授权来源"],
      ["om_legacy_bot", "旧版本入队，没记下是哪一次请求"],
      ["om_bare_projects", "没记下列出的项目"],
      ["om_bare_digest", "没记下列出的卡"],
      ["om_bare_reply", "没记下是哪个项目"],
      ["om_legacy_confirm", "旧版本入队，没记下是哪一次请求"],
      ["om_legacy_bare", "旧版本入队，没记下是哪一次请求"],
    ] as const) {
      assert.equal(WITHHELD.exec(repliesTo(messageId))?.[1], why, `${messageId}：只发固定说明`);
    }
    assert.equal((await db.select().from(imOutbox).where(eq(imOutbox.state, "pending"))).length, 0, "都落了结局，不卡在队列里");
  }

  im.relay.stop();
  im.reconciler.stop();
  im.sender.stop();
  console.log("test-im-requests: ok");
} catch (error) {
  failure = error;
} finally {
  await new Promise((resolve) => setTimeout(resolve, 300));
  await releaseTmpDb();
  rmSync(stage, { recursive: true, force: true });
}
if (failure) {
  console.error(failure);
  process.exit(1);
}
