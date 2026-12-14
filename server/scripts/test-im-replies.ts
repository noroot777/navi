// 回给发话人的那一句（scope.ts reply）：他自己这次操作的结局 —— 接口报错、拒绝的原因、Bot 没了、
// 等不到 Bot 回复。报错原文常带着项目里的字，所以出口照样核：还是请求进来那一刻的那个人（绑定实例在那一刻
// 记下，办完之后不按现状重新盖）、他此刻还看得见那个项目。核不过不发原文，换成一句不含 navi 数据的固定说明 ——
// 「看不到了 / 解绑了」常常正是报错要说的事，一声不吭他只会以为没收到。
//
// 钉住的几件事：
// ① 任务删了：回它的失败卡发 /retry、回它的卡发 /stop，点它确认卡上的「确定」没办成 —— 原因都发得出去；
// ② Bot 删了：等回复时说一句「删掉了」照发；等回复的这段时间里解绑 / 换绑：等满时限的说明只发固定说明；
// ⑥ 办着的时候解绑 / 换绑（命令、卡片按钮慢路径和快路径）：报错原文一个字不发，只发固定说明；什么都没变照发原文；
// ③ 多人模式：被移出项目的人回自己任务的卡发 /reply、/retry、/stop —— 只发固定说明；看得到的照发；
//    办着的时候任务删了、他也被移出了项目，同样只发固定说明；旧版本积压的群消息、没记请求的旧行都不放行；
// ④ 只推标题：报错换成短句；
// ⑤ 时间线补记：时间线和系统提示两边都没记上，待记就留着，下次 recover() 补上。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireTmpDb, releaseTmpDb } from "./tmp-db.js";

const stage = mkdtempSync(join(tmpdir(), "navi-im-replies-"));
process.env.NAVI_DB = join(stage, "ash.db");
process.env.NAVI_RUNS_DIR = join(stage, "runs");
process.env.NAVI_BOTS_DIR = join(stage, "bots");
requireTmpDb("test-im-replies");

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let failure: unknown = null;
try {
  const { db, dbClient, ensureSchema } = await import("../src/db/index.js");
  const { projects, tasks } = await import("../src/db/schema.js");
  const { taskNotices } = await import("../src/db/schema-task-notice.js");
  const { imActions, imBindings, imInbound, imOutbox } = await import("../src/db/schema-im.js");
  const { and, eq, inArray } = await import("drizzle-orm");
  const mode = await import("../src/auth/mode.js");
  const store = await import("../src/auth/store.js");
  const visibility = await import("../src/auth/visibility.js");
  const { bindingOf, unbindOwner } = await import("../src/im/binding.js");
  const { createEnvelope } = await import("../src/im/envelopes.js");
  const { patchOptions } = await import("../src/im/meta.js");
  const { originOf, requestScope } = await import("../src/im/scope.js");
  const { APP, OWNER, FakeFeishu, buildApp, assemble, contentOf, buttonsOf, makeBot, dropBot } = await import("./im-fixture.js");

  await ensureSchema();
  const app = buildApp();
  const fake = new FakeFeishu();
  const im = await assemble(app, fake);

  const at = new Date().toISOString();
  mkdirSync(join(stage, "repo"), { recursive: true });
  await db.insert(projects).values({ id: "p1", name: "飞书项目", repoPath: join(stage, "repo"), apiKeys: null, createdAt: at } as never);
  await db.insert(imBindings).values({ channel: "feishu", appId: APP, openId: OWNER, userId: null, boundAt: at });
  const dest = { receiveType: "open_id" as const, receiveId: OWNER, recipientOpenId: OWNER };
  const sentText = () => fake.sends().map((call) => JSON.stringify(contentOf(call))).join("\n");
  const repliesTo = (messageId: string) => fake.sends().filter((call) => call.path.includes(`/messages/${messageId}/reply`))
    .map((call) => JSON.stringify(contentOf(call))).join("\n");
  // 重试接口的报错原文带着项目里的字（受控输入）。fakeRetry 打开时 /retry 不进真接口、回这一句；stall 在就先停在那里。
  const SECRET = "部署项目「内部客户甲」失败：/private/customer-a/deploy.sh 无法执行";
  const WITHHELD = /这次操作的结果不在飞书里显示了（([^）]+)），请到 Navi 网页查看。/;
  const gate = () => {
    let reached!: () => void;
    let release!: () => void;
    const arrived = new Promise<void>((resolve) => { reached = resolve; });
    const opened = new Promise<void>((resolve) => { release = resolve; });
    return { arrived, opened, reached, release };
  };
  let fakeRetry = false;
  let stall: ReturnType<typeof gate> | null = null;
  const realPost = im.navi.post.bind(im.navi);
  im.navi.post = (async (who: never, path: `/api/${string}`, body?: unknown) => {
    if (!fakeRetry || !path.endsWith("/retry")) return realPost(who, path, body);
    const held = stall;
    if (held) { held.reached(); await held.opened; }
    return { ok: false, status: 409, error: SECRET, data: {} };
  }) as typeof im.navi.post;
  /** 请求进了 /retry、停在那里时做 change，再放行。返回 run 的结果。 */
  const during = async <T>(run: () => Promise<T>, change: () => Promise<unknown>): Promise<T> => {
    const held = stall = gate();
    const pending = run();
    await held.arrived;
    await change();
    held.release();
    const result = await pending;
    stall = null;
    return result;
  };

  // ── ① 任务删了 ───────────────────────────────────────────────────────────
  {
    await db.insert(tasks).values([{
      id: "tx", projectId: "p1", title: "要删的任务", body: "", status: "paused", question: "选哪个？",
      questionOptions: JSON.stringify(["甲", "乙"]), createdAt: at, updatedAt: at,
    }, {
      id: "txf", projectId: "p1", title: "要删的失败任务", body: "", status: "failed", endedAt: at, createdAt: at, updatedAt: at,
    }] as never);
    await im.reconciler.reconcile(["tx", "txf"]);
    await im.settle();
    const card = (await db.select().from(imOutbox).where(eq(imOutbox.taskId, "tx"))).find((row) => row.state === "sent")!;
    assert.ok(card?.messageId, "提问卡发出去了");
    const failedCard = (await db.select().from(imOutbox).where(eq(imOutbox.taskId, "txf"))).find((row) => row.state === "sent")!;
    assert.equal(failedCard?.kind, "failed", "失败卡发出去了");
    // 确认卡在任务还在时就出来了；「确定」放慢，走「处理中 → 结果改卡」那一路。
    const stop = await im.say({ text: "/stop", parentId: card.messageId! });
    await im.settle();
    const confirm = fake.sends().find((call) => call.path.includes(`/messages/${stop}/reply`))!;
    const value = buttonsOf(contentOf(confirm)).find((button) => button.value?.op === "confirm")!.value!;
    const confirmed = im.commands.confirmed.bind(im.commands);
    im.commands.confirmed = async (principal, payload) => { await sleep(3_000); return confirmed(principal, payload); };

    await db.delete(tasks).where(inArray(tasks.id, ["tx", "txf"]));
    fake.reset();
    const retry = await im.say({ text: "/retry", parentId: failedCard.messageId! });
    const stopAgain = await im.say({ text: "/stop", parentId: card.messageId! });
    await im.settle();
    assert.match(repliesTo(retry), /没能重试：/, "任务删了，/retry 的原因照发");
    assert.match(repliesTo(stopAgain), /停不了：/, "任务删了，/stop 直接说停不了，不出一张发不出去的确认卡");
    assert.equal((await db.select().from(imOutbox).where(eq(imOutbox.kind, "confirm"))).length, 1, "没给删了的任务再出确认卡");

    await im.click(OWNER, value);
    await sleep(3_400);
    await im.settle();
    assert.match(repliesTo(card.messageId!) + sentText(), /没办成：/, "点「确定」没办成：原因照发，不按卡的来源拦");
    im.commands.confirmed = confirmed;
  }

  // ── ② Bot 没了；等回复的这段时间里解绑 / 换绑 ───────────────────────────
  {
    const bot = await makeBot(app, "回复测试");
    /** 发给 Bot 时盖下的那份底子（bot-relay.ts post）：按此刻这一次绑定。 */
    const posted = async () => requestScope(originOf(dest, (await bindingOf(APP, OWNER))!), { kind: "bot", botId: bot.id });
    const waiting = async (id: string, since: string) => db.insert(imInbound).values({
      id: `msg:${id}`, channel: "feishu", appId: APP, openId: OWNER, chatId: "oc_p2p", chatType: "p2p", kind: "bot",
      taskId: bot.taskId, state: "sent", detail: JSON.stringify({ at: since, key: `feishu:msg:${id}` }),
      scope: JSON.stringify(await posted()), createdAt: since, updatedAt: since,
    } as never);
    const stateOf = async (id: string) => (await db.select().from(imInbound).where(eq(imInbound.id, `msg:${id}`))).at(0)!.state;

    // 等回复的这段时间里解绑了（等满 20 分钟才说）：说明句按发给 Bot 那一刻的绑定核，不发原文。
    const long = new Date(Date.now() - 21 * 60_000).toISOString();
    await waiting("om_bot_gone", long);
    await unbindOwner("");
    fake.reset();
    await im.relay.poll();
    await im.settle();
    assert.equal(await stateOf("om_bot_gone"), "replied", "等满了：这一句了结");
    assert.doesNotMatch(repliesTo("om_bot_gone"), /等了 20 分钟/, "解绑了：等不到回复的说明原文不发");
    assert.equal(WITHHELD.exec(repliesTo("om_bot_gone"))?.[1], "收件人已解绑或换了绑定");
    await db.insert(imBindings).values({ channel: "feishu", appId: APP, openId: OWNER, userId: null, boundAt: at });

    // 换绑了：同样按发出去那一刻的那一次绑定核。
    await waiting("om_bot_rebound", long);
    await unbindOwner("");
    await db.insert(imBindings).values({ channel: "feishu", appId: APP, openId: OWNER, userId: null, boundAt: new Date(Date.now() + 500).toISOString() });
    fake.reset();
    await im.relay.poll();
    await im.settle();
    assert.doesNotMatch(repliesTo("om_bot_rebound"), /等了 20 分钟/, "换绑了：说明原文不发");
    assert.equal(WITHHELD.exec(repliesTo("om_bot_rebound"))?.[1], "收件人已解绑或换了绑定");
    await unbindOwner("");
    await db.insert(imBindings).values({ channel: "feishu", appId: APP, openId: OWNER, userId: null, boundAt: at });

    // 什么都没变：等满时限的说明照发。
    await waiting("om_bot_slow", long);
    fake.reset();
    await im.relay.poll();
    await im.settle();
    assert.match(repliesTo("om_bot_slow"), /这句好像没发进 Navi（等了 20 分钟都没被 Bot 收下）/, "绑定没变：一直没被收下的说明照发");

    // 发出去了、回复还没来，Bot 被删了：说一声，不当成还在等。
    await waiting("om_bot_deleted", new Date().toISOString());
    await dropBot(app, bot.id);
    fake.reset();
    await im.relay.poll();
    await im.settle();
    assert.match(repliesTo("om_bot_deleted"), /这个 Bot 已经删掉了/, "Bot 删了：说明照发");
    assert.equal(await stateOf("om_bot_deleted"), "replied");
    fake.reset();
    await im.relay.poll();
    await im.settle();
    assert.equal(repliesTo("om_bot_deleted"), "", "了结过的不再说第二遍");
  }

  // ── ⑥ 办着的时候解绑 / 换绑 ─────────────────────────────────────────────
  {
    fakeRetry = true;
    const failedCardOf = async (id: string) => {
      await db.insert(tasks).values({ id, projectId: "p1", title: `失败任务 ${id}`, body: "", status: "failed", endedAt: at, createdAt: at, updatedAt: at } as never);
      await im.reconciler.reconcile([id]);
      await im.settle();
      const row = (await db.select().from(imOutbox).where(eq(imOutbox.taskId, id))).find((item) => item.kind === "failed" && item.state === "sent");
      assert.ok(row?.messageId, `${id} 的失败卡发出去了`);
      return row!;
    };
    const bindAgain = (boundAt: string) => db.insert(imBindings).values({ channel: "feishu", appId: APP, openId: OWNER, userId: null, boundAt });
    const retryOn = (card: { messageId: string | null }) => () => im.say({ text: "/retry", parentId: card.messageId! });

    // 什么都没变：原文照发（他自己这一下的结局）。
    const kept = await failedCardOf("tr0");
    fake.reset();
    const same = await during(retryOn(kept), async () => {});
    await im.settle();
    assert.match(repliesTo(same), /没能重试：部署项目「内部客户甲」/, "绑定没变：报错原文照发");

    // 请求已经进了接口，网页上解绑：原账号不再收到报错原文。
    fake.reset();
    const unbound = await during(retryOn(kept), () => unbindOwner(""));
    await im.settle();
    assert.doesNotMatch(sentText(), /内部客户甲|customer-a/, "解绑了：报错原文一个字不发");
    assert.equal(WITHHELD.exec(repliesTo(unbound))?.[1], "收件人已解绑或换了绑定", "只回一句固定说明");
    const withheld = (await db.select().from(imOutbox).where(eq(imOutbox.replyTo, unbound))).at(0)!;
    assert.equal(withheld.state, "sent");
    assert.doesNotMatch(withheld.content, /内部客户甲/, "库里那份也换成了固定说明");
    assert.deepEqual(JSON.parse(withheld.scope!), { kind: "system" }, "换上的那句不含 navi 数据");

    // 换绑：同一个飞书账号重新绑了一次（新的实例）—— 也不发。
    await bindAgain(new Date(Date.now() + 1_000).toISOString());
    const rebindCard = await failedCardOf("tr1");
    fake.reset();
    const rebound = await during(retryOn(rebindCard), async () => {
      await unbindOwner("");
      await bindAgain(new Date(Date.now() + 2_000).toISOString());
    });
    await im.settle();
    assert.doesNotMatch(sentText(), /内部客户甲/, "换绑了：报错原文不发");
    assert.equal(WITHHELD.exec(repliesTo(rebound))?.[1], "收件人已解绑或换了绑定");

    // 卡片上的「重试」，慢路径（先回「处理中」、没办成的原因回复在卡下面）：点下去之后解绑。
    const slowCard = await failedCardOf("tr2");
    fake.reset();
    const retryValue = buttonsOf(JSON.parse(slowCard.content)).find((button) => button.value?.op === "retry")!.value!;
    const slow = stall = gate();
    const pressing = im.click(OWNER, retryValue);
    await slow.arrived;
    // 回执的计时器 unref 了：这边另挂一个，免得进程以为没事可等。
    const [response] = await Promise.all([pressing, sleep(2_600)]);
    assert.match(JSON.stringify(response), /处理中/, "慢路径：先回「处理中」");
    await unbindOwner("");
    slow.release();
    stall = null;
    await sleep(300);
    await im.settle();
    const fail = (await db.select().from(imOutbox).where(eq(imOutbox.kind, "fail"))).find((row) => row.replyTo === slowCard.messageId)!;
    assert.ok(fail, "没办成的原因回复入队了");
    assert.doesNotMatch(fail.content, /内部客户甲/, "按钮慢路径：解绑了不发报错原文");
    assert.equal(WITHHELD.exec(repliesTo(slowCard.messageId!))?.[1], "收件人已解绑或换了绑定");
    assert.doesNotMatch(sentText(), /内部客户甲/);

    // 快路径（结局随回执带回去，只有 toast）：点下去之后换绑，toast 里也不带原文。
    await bindAgain(new Date(Date.now() + 3_000).toISOString());
    const quickCard = await failedCardOf("tr3");
    const quickValue = buttonsOf(JSON.parse(quickCard.content)).find((button) => button.value?.op === "retry")!.value!;
    const quick = await during(() => im.click(OWNER, quickValue), async () => {
      await unbindOwner("");
      await bindAgain(new Date(Date.now() + 4_000).toISOString());
    });
    assert.doesNotMatch(JSON.stringify(quick), /内部客户甲/, "按钮快路径：换绑了，toast 不带原文");
    assert.match(JSON.stringify(quick), /没办成，原因见 Navi。/);
    await unbindOwner("");
    await bindAgain(at);
    fakeRetry = false;
  }

  // ── ⑤ 时间线补记 ─────────────────────────────────────────────────────────
  {
    const outboxId = (await db.select({ id: imOutbox.id }).from(imOutbox).where(eq(imOutbox.appId, APP)).limit(1)).at(0)!.id;
    const envelope = await createEnvelope({ outboxId, taskId: "tz", action: "retry", recipientOpenId: OWNER, generation: "g" });
    await db.update(imActions).set({ usedAt: at, result: "已重试", audit: "经飞书（我）点了「重试」" }).where(eq(imActions.id, envelope));
    // tz 没有会话（时间线记不进去），系统提示的写入也被拦下。
    await dbClient.execute("CREATE TRIGGER im_test_notice BEFORE INSERT ON task_notices BEGIN SELECT RAISE(ABORT, 'injected'); END");
    await im.actions.recover();
    const pending = (await db.select().from(imActions).where(eq(imActions.id, envelope))).at(0)!;
    assert.equal(pending.audit, "经飞书（我）点了「重试」", "两边都没记上：待记留着");
    await dbClient.execute("DROP TRIGGER im_test_notice");
    await im.actions.recover();
    assert.equal((await db.select().from(imActions).where(eq(imActions.id, envelope))).at(0)!.audit, null, "补记上了才清");
    assert.equal((await db.select().from(taskNotices).where(eq(taskNotices.taskId, "tz"))).length, 1, "记成了一条系统提示");
  }

  // ── ③ 多人模式：被移出项目的人 ───────────────────────────────────────────
  // 卡只推给任务的主人（recipients.ts）：bob 的任务建在 alice 的项目里，bob 是成员。
  const root = join(stage, "root");
  for (const dir of ["alice", "bob"]) mkdirSync(join(root, dir), { recursive: true });
  await mode.setInstanceMode("multi", root);
  const alice = await store.createUser({ name: "alice", role: "member", dirName: "alice", gitName: "A", gitEmail: "a@x", createdBy: null });
  const bob = await store.createUser({ name: "bob", role: "member", dirName: "bob", gitName: "B", gitEmail: "b@x", createdBy: alice.id });
  for (const user of [alice, bob]) await store.updateUser(user.id, { status: "active" });
  mkdirSync(join(root, "alice", "pa"), { recursive: true });
  await db.insert(projects).values({ id: "pa", name: "pa", repoPath: join(root, "alice", "pa"), apiKeys: null, createdAt: at, ownerUserId: alice.id } as never);
  await visibility.addProjectMember({ projectId: "pa", userId: alice.id, role: "member", addedBy: alice.id });
  await visibility.addProjectMember({ projectId: "pa", userId: bob.id, role: "member", addedBy: alice.id });
  await db.insert(imBindings).values({ channel: "feishu", appId: APP, openId: "ou_bob", userId: bob.id, boundAt: at });
  const bobDest = { receiveType: "open_id" as const, receiveId: "ou_bob", recipientOpenId: "ou_bob" };
  const bobFailedCard = async (id: string) => {
    await db.insert(tasks).values({ id, projectId: "pa", title: `bob 的 ${id}`, body: "", status: "failed", createdAt: at, updatedAt: at, endedAt: at, ownerUserId: bob.id } as never);
    await im.reconciler.run(() => im.reconciler.reconcile([id]));
    await im.settle();
    const row = (await db.select().from(imOutbox).where(and(eq(imOutbox.taskId, id), eq(imOutbox.receiveId, "ou_bob")))).at(0)!;
    assert.ok(row?.messageId, `${id} 的失败卡发到 bob 的单聊了：${row?.state} ${row?.resolution}`);
    assert.equal(row.kind, "failed");
    return row;
  };
  const bobCard = await bobFailedCard("tg");
  const asBob = (text: string, parentId?: string) => im.say({ openId: "ou_bob", text, parentId });
  {
    await visibility.removeProjectMember("pa", bob.id);
    fake.reset();
    const reply = await asBob("/reply 换个思路", bobCard.messageId!);
    const retry = await asBob("/retry", bobCard.messageId!);
    const stop = await asBob("/stop", bobCard.messageId!);
    await im.settle();
    // 他看不到这个项目了：报错里可能就带着那个项目的字，只发固定说明。
    for (const [said, what] of [[reply, "/reply"], [retry, "/retry"], [stop, "/stop"]] as const) {
      assert.equal(WITHHELD.exec(repliesTo(said))?.[1], "看不到这个项目了", `看不到项目的成员 ${what}：只发固定说明`);
    }
    assert.doesNotMatch(repliesTo(reply) + repliesTo(retry) + repliesTo(stop), /没发进任务：|没能重试：|停不了：/);

    // 看得到的成员：原因照发。
    await visibility.addProjectMember({ projectId: "pa", userId: bob.id, role: "member", addedBy: alice.id });
    fakeRetry = true;
    fake.reset();
    const seen = await asBob("/retry", bobCard.messageId!);
    await im.settle();
    assert.match(repliesTo(seen), /没能重试：部署项目「内部客户甲」/, "看得到项目的成员：原因照发");
  }

  // ── ④ 只推标题 ───────────────────────────────────────────────────────────
  {
    await patchOptions({ titleOnlyProjectIds: ["pa"] });
    fake.reset();
    const retry = await asBob("/retry", bobCard.messageId!);
    await im.settle();
    assert.match(repliesTo(retry), /没能重试，原因见 Navi。/, "只推标题：换成短句");
    assert.doesNotMatch(repliesTo(retry), /没能重试：/);
    await patchOptions({ titleOnlyProjectIds: [] });
  }

  // ── ③ 续：旧版本积压的行 ─────────────────────────────────────────────────
  {
    im.sender.stop();
    const retry = await asBob("/retry", bobCard.messageId!);
    const sample = (await db.select().from(imOutbox).where(eq(imOutbox.replyTo, retry))).at(0)!;
    im.sender.start();
    await im.settle();
    const bound = (await bindingOf(APP, "ou_bob"))!.boundAt;
    const signed = JSON.stringify(requestScope(originOf(bobDest, (await bindingOf(APP, "ou_bob"))!), { kind: "reply", projectId: "pa" }));
    // 飞书群已经不接了：旧版本积压的群消息，来源再全也不放行。
    const toGroup = { ...sample, receiveType: "chat_id", receiveId: "oc_pa", recipientOpenId: null, scope: signed };
    assert.deepEqual(await im.reconciler.exits.admission(toGroup as never), { ok: false, why: "群消息已不发送" });
    // 旧版本入队的（没有 request，办完才盖的）认不出是哪一次请求。
    const legacy = { ...sample, scope: JSON.stringify({ kind: "reply", projectId: null, bound }) };
    assert.deepEqual(await im.reconciler.exits.admission(legacy as never), { ok: false, why: "旧版本入队，没记下是哪一次请求" });
    assert.deepEqual(await im.reconciler.exits.admission({ ...sample, scope: signed } as never), { ok: true, titleOnly: false }, "同一行单聊照发");
  }

  // ── ③ 续：办着的时候任务删了，他也被移出了项目 ─────────────────────────
  // 项目按请求进来那一刻定（scope.ts replyScope）：办完再按任务查就查不到项目，核不了他还看不看得见。
  {
    const dropBob = (id: string) => async () => {
      await visibility.removeProjectMember("pa", bob.id);
      await db.delete(tasks).where(eq(tasks.id, id));
    };

    const said = await bobFailedCard("tgd");
    fake.reset();
    const retry = await during(() => asBob("/retry", said.messageId!), dropBob("tgd"));
    await im.settle();
    assert.doesNotMatch(sentText(), /内部客户甲/, "任务删了、他也看不到了：/retry 的报错原文不发");
    assert.equal(WITHHELD.exec(repliesTo(retry))?.[1], "看不到这个项目了", "照样按那个项目核");

    // 回复任务卡（/reply）：报错那一句同样按办之前的项目核。
    await visibility.addProjectMember({ projectId: "pa", userId: bob.id, role: "member", addedBy: alice.id });
    const replied = await bobFailedCard("tgr");
    const realReply = im.navi.post;
    im.navi.post = (async (who: never, path: `/api/${string}`, body?: unknown) => {
      if (!path.endsWith("/reply")) return realReply(who, path, body);
      if (stall) { stall.reached(); await stall.opened; }
      return { ok: false, status: 409, error: SECRET, data: {} };
    }) as typeof im.navi.post;
    fake.reset();
    const reply = await during(() => asBob("/reply 换个思路", replied.messageId!), dropBob("tgr"));
    await im.settle();
    im.navi.post = realReply;
    assert.doesNotMatch(sentText(), /内部客户甲/, "/reply：任务删了、他也看不到了，报错原文不发");
    assert.equal(WITHHELD.exec(repliesTo(reply))?.[1], "看不到这个项目了");

    await visibility.addProjectMember({ projectId: "pa", userId: bob.id, role: "member", addedBy: alice.id });
    const pressed = await bobFailedCard("tgb");
    const value = buttonsOf(JSON.parse(pressed.content)).find((button) => button.value?.op === "retry")!.value!;
    fake.reset();
    const toast = await during(() => im.click("ou_bob", value), dropBob("tgb"));
    await im.settle();
    assert.doesNotMatch(JSON.stringify(toast) + sentText(), /内部客户甲/, "按钮：任务删了、他也看不到了，不带原文");
    assert.match(JSON.stringify(toast), /没办成，原因见 Navi。/);
  }

  im.reconciler.stop();
  im.sender.stop();
  console.log("test-im-replies: ok");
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
