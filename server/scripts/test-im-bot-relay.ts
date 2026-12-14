// 飞书单聊 = 和一个 Bot 说话（docs/bots.md §9；理由见 server/src/im/bot-relay.ts、dm-bot.ts、scope.ts 的文件头）。
//
// 钉住的几件事：
// ① replyIn：按凭据认发言（当场投递记在 clientKey、从待发送合进一轮的记在 clientKeys）—— 正文一样、只发了图、
//    网页上恰好说了相近的话都不会认错；系统代写的唤醒不算；回复是它到下一句发言之前 Bot 说的每一段（连起来）；
//    下一句开始了才算说完（closed）；
// ② 交给哪个 Bot：一个都没有 = null；没选过 = 第一个建的；选了就是选的那个；选的删了退回第一个；
//    设置接口只收自己名下的 Bot（别人的、不存在的 400），飞书身份改不了这一项；多人模式下 Bot 私有；
// ③ post：没有 Bot 回一句先去建、记成失败；有就以他的身份 POST /api/tasks/<对话>/reply（正文 + 凭据 + 附件），
//    记下 sent、发出那一刻、凭据和 Bot 的授权；还排在待发送里的排多久都等；被撤回了说一声；接口明确拒了 → 说一声、
//    记失败；5xx 结局不明 → 说一声、照常等；
// ④ poll：对话停下来了就从会话记录里认回复、发回飞书（回在他那条消息下面，带 Bot 的授权，同一句只发一次）；
//    对话还在跑、这一句的回复还没说完就等；下一句已经开始了不用等对话停；还没轮到（找不到发言）就等；
//    两句一模一样的各回各的；引导进在跑回合的也认得到、随后换了执行器（收下它的会话不再最新）照样认得到；
//    按发言身份（会话 + 记录号）去重，同一毫秒的两条发言各发各的；几句被一轮答掉只发一次；太长的截断、附上 Bot 的链接；
//    一直没被收下的到点说一声（排队的从送出算）；一行坏了不挡后面的；
// ⑤ 出口：Bot 回复（scope bot）只在 Bot 还在、他还看得见时放行；旧版本积压的群消息（chat_id）一律不放行。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireTmpDb, releaseTmpDb } from "./tmp-db.js";

const stage = mkdtempSync(join(tmpdir(), "navi-im-bot-relay-"));
process.env.NAVI_DB = join(stage, "ash.db");
process.env.NAVI_RUNS_DIR = join(stage, "runs");
process.env.NAVI_BOTS_DIR = join(stage, "bots");
requireTmpDb("test-im-bot-relay");

let failure: unknown = null;
try {
  const { db, ensureSchema } = await import("../src/db/index.js");
  const { bots, scheduledMessages, tasks } = await import("../src/db/schema.js");
  const { imBindings, imInbound, imOutbox } = await import("../src/db/schema-im.js");
  const { and, eq } = await import("drizzle-orm");
  const { parseSessionOutput } = await import("@navi/shared/session-output");
  const mode = await import("../src/auth/mode.js");
  const store = await import("../src/auth/store.js");
  const { dispatchAsIm } = await import("../src/auth/im-actor.js");
  const { invalidateBotIndex } = await import("../src/bot/registry.js");
  const { bindingOf, ownerKeyOf } = await import("../src/im/binding.js");
  const { dmBotOf, setDmBot } = await import("../src/im/dm-bot.js");
  const { BotRelay, NO_BOT, botClientKey, replyIn } = await import("../src/im/bot-relay.js");
  const { patchOptions } = await import("../src/im/meta.js");
  const { admit, originOf } = await import("../src/im/scope.js");
  const { APP, OWNER, FakeFeishu, buildApp, assemble, contentOf, textOf, makeBot, dropBot, writeBotTurn } = await import("./im-fixture.js");

  await ensureSchema();
  const app = buildApp();
  const fake = new FakeFeishu();
  const im = await assemble(app, fake);
  const at = new Date().toISOString();
  const later = (ms: number) => new Date(Date.parse(at) + ms).toISOString();
  await db.insert(imBindings).values({ channel: "feishu", appId: APP, openId: OWNER, userId: null, boundAt: at });
  const call = async (path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.fetch(new Request(`http://127.0.0.1:4317${path}`, {
      method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
    }));
    return { status: res.status, json: await res.json().catch(() => ({})) as any };
  };
  const repliesTo = (messageId: string) => fake.sends().filter((send) => send.path.includes(`/messages/${messageId}/reply`))
    .map((send) => textOf(contentOf(send)));
  const rowOf = async (messageId: string) => (await db.select().from(imInbound).where(eq(imInbound.id, `msg:${messageId}`))).at(0)!;

  // ── ① replyIn：按凭据认发言 ─────────────────────────────────────────────
  {
    const key = botClientKey("msg:om_unit");
    const user = (text: string, ms: number, extra: { key?: string; keys?: string[]; bySystem?: true; seq?: number } = {}) => ({
      kind: "user" as const, text, at: later(ms), ...(extra.seq !== undefined ? { seq: extra.seq } : {}),
      ...(extra.bySystem ? { bySystem: true as const } : {}), ...(extra.key ? { clientKey: extra.key } : {}), ...(extra.keys ? { clientKeys: extra.keys } : {}),
    });
    const agent = (text: string) => ({ kind: "agent" as const, text });

    assert.equal(key, "feishu:msg:om_unit");
    assert.equal(replyIn([user("今天的任务有哪些", 2000), agent("网页上问的")], key), null, "正文一样、没带这把凭据：不算（网页上恰好问了同一句）");
    assert.equal(replyIn([user("今天的任务有哪些", 2000, { bySystem: true }), agent("唤醒那一轮")], key), null, "系统代写的唤醒不算");
    assert.equal(replyIn([user("附件：/tmp/web.png", 2000), agent("网页上那张图")], key), null, "只发了图：不会认到网页上发言后面的第一句");
    assert.equal(replyIn([user("x", 2000, { key: botClientKey("msg:om_other") }), agent("x")], key), null, "别的凭据不算");

    const found = replyIn([
      user("今天的任务有哪些", 1000, { key: botClientKey("msg:om_before") }), agent("上一次同样那句的回复"),
      user("今天的任务有哪些", 3000, { key }), agent("  第一段  "), { kind: "system" as const, text: "旁注", at: later(3100) }, agent(""), agent("第二段"),
    ], key)!;
    assert.deepEqual(found, { subject: key, text: "第一段\n\n第二段", closed: false }, "两句一模一样：各认各的；几段连起来；没说完就是没说完");

    const closed = replyIn([user("今天的任务有哪些", 2000, { key }), agent("答了"), user("下一句", 4000), agent("下一句的回复")], key)!;
    assert.deepEqual(closed, { subject: key, text: "答了", closed: true }, "下一句开始了：这一句说完了，后面的不算");
    const wokenAfter = replyIn([user("今天的任务有哪些", 2000, { key }), agent("答了"), user("哨兵醒了", 4000, { bySystem: true }), agent("醒来说的")], key)!;
    assert.deepEqual([wokenAfter.text, wokenAfter.closed], ["答了", true], "系统唤醒也算下一句发言");
    assert.deepEqual(replyIn([user("今天的任务有哪些", 2000, { key })], key), { subject: key, text: "", closed: false }, "认到了、还没回复");

    const merged = [user("第一件\n\n第二件", 2000, { keys: [botClientKey("msg:om_a"), key] }), agent("一起答了")];
    assert.deepEqual(replyIn(merged, key), { subject: `${botClientKey("msg:om_a")},${key}`, text: "一起答了", closed: false }, "排着队合进一轮：clientKeys 里有就算");
    assert.equal(replyIn(merged, botClientKey("msg:om_a"))!.subject, replyIn(merged, key)!.subject, "合进同一轮的几句认到同一个 subject（只发一次）");

    // subject 是发言的身份（记录号），不是发言时刻：同一毫秒的两条发言是两条，各发各的。
    const other = botClientKey("msg:om_same_ms");
    const sameMs = [user("一", 2000, { key, seq: 7 }), agent("答一"), user("二", 2000, { key: other, seq: 9 }), agent("答二")];
    assert.deepEqual([replyIn(sameMs, key)!.subject, replyIn(sameMs, other)!.subject], ["#7", "#9"], "同一毫秒：身份照样不同");
    assert.equal(replyIn([{ kind: "user" as const, text: "没记时刻", clientKey: key, seq: 3 }, agent("照认")], key)!.text, "照认", "不靠发言时刻认");

    // 照会话记录的格式走一遍解析（写的是 im-fixture writeBotTurn 那种）。
    const raw = [
      `\x1e${JSON.stringify({ t: "user", agent: "claude", text: "今天的任务有哪些", at: later(2000), clientKey: key })}`,
      "解析出来的回复", `\x1e${JSON.stringify({ t: "agentEnd", at: later(2500) })}`,
      `\x1e${JSON.stringify({ t: "user", agent: "claude", text: "合并的", at: later(3000), clientKeys: ["feishu:msg:om_m1", "feishu:msg:om_m2"] })}`,
      "合并的回复",
    ].join("\n");
    assert.equal(replyIn(parseSessionOutput(raw), key)!.text, "解析出来的回复");
    assert.equal(replyIn(parseSessionOutput(raw), "feishu:msg:om_m2")!.text, "合并的回复", "clientKeys 经解析保留下来");
  }

  // ── ② 交给哪个 Bot ───────────────────────────────────────────────────────
  const owner = ownerKeyOf(null);
  assert.equal(await dmBotOf(owner), null, "一个 Bot 都没有");
  assert.deepEqual((await call("/api/im/feishu/dm-bot")).json, { botId: null });
  const first = await makeBot(app, "老大");
  const second = await makeBot(app, "老二");
  {
    assert.equal((await dmBotOf(owner))?.id, first.id, "没选过：第一个建的");
    assert.deepEqual((await call("/api/im/feishu/dm-bot")).json, { botId: first.id });
    assert.equal(await setDmBot(owner, "no-such-bot"), false);
    const put = await call("/api/im/feishu/dm-bot", "PUT", { botId: second.id });
    assert.deepEqual([put.status, put.json], [200, { botId: second.id }]);
    assert.deepEqual((await call("/api/im/feishu/dm-bot")).json, { botId: second.id }, "选了就是选的那个");
    assert.equal((await call("/api/im/feishu/dm-bot", "PUT", { botId: "no-such-bot" })).status, 400, "不存在的 400");
    assert.equal((await call("/api/im/feishu/dm-bot", "PUT", {})).status, 400, "没给 botId 400");

    // 别人名下的 Bot（直接改归属，模拟另一个账号建的）：选不了，也不当成他的。
    const third = await makeBot(app, "别人的");
    await db.update(bots).set({ ownerUserId: "u_other" }).where(eq(bots.id, third.id));
    await invalidateBotIndex();
    const refused = await call("/api/im/feishu/dm-bot", "PUT", { botId: third.id });
    assert.deepEqual([refused.status, refused.json.error], [400, "没有这个 Bot"], "别人的 Bot 选不了");
    assert.equal((await dmBotOf(owner))?.id, second.id, "选择没被改");

    // 飞书身份改不了这一项（不在白名单里）。
    const viaIm = await dispatchAsIm(app.fetch, { channel: "feishu", appId: APP, openId: OWNER }, { method: "PUT", path: "/api/im/feishu/dm-bot", body: { botId: first.id } });
    assert.equal(viaIm.status, 403, "飞书里改不了交给哪个 Bot");
  }

  // ── ③ post ───────────────────────────────────────────────────────────────
  type Sent = { who: unknown; path: string; body: any };
  const posts: Sent[] = [];
  let answer: () => unknown = () => ({ ok: true, status: 200, data: {} });
  const relay = new BotRelay({
    appId: APP, commands: im.commands,
    navi: { post: async (who: unknown, path: string, body: unknown) => { posts.push({ who, path, body }); return answer(); } } as never,
  });
  const dest = { receiveType: "open_id" as const, receiveId: OWNER, recipientOpenId: OWNER };
  const principal = { channel: "feishu" as const, appId: APP, openId: OWNER };
  let serial = 0;
  /** 一句单聊进来（只落一行 im_inbound，不走 inbound 的其余分支），交给 relay.post。 */
  const send = async (text: string, paths: string[] = [], via = relay) => {
    const messageId = `om_bot_${++serial}`;
    await db.insert(imInbound).values({
      id: `msg:${messageId}`, channel: "feishu", appId: APP, openId: OWNER, chatId: "oc_p2p", chatType: "p2p",
      kind: "bot", state: "received", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    } as never);
    const binding = (await bindingOf(APP, OWNER))!;
    const ok = await via.post({ messageId, principal, binding, dest, origin: originOf(dest, binding), card: null }, `msg:${messageId}`, text, paths);
    return { messageId, ok };
  };
  const waitOf = async (messageId: string) => JSON.parse((await rowOf(messageId)).detail!) as { at: string; key: string };
  /** 这一句随发出去的凭据（会话记录里那条用户发言上记的就是它）。 */
  const keyOf = (messageId: string) => botClientKey(`msg:${messageId}`);
  /** 把这一句的发出时刻往前拨（测「等了多久」）。 */
  const age = async (messageId: string, ms: number) => {
    const wait = await waitOf(messageId);
    await db.update(imInbound).set({ detail: JSON.stringify({ ...wait, at: new Date(Date.now() - ms).toISOString() }) }).where(eq(imInbound.id, `msg:${messageId}`));
  };
  const chosen = second;
  {
    const hello = await send("  你好，看下日志  ", ["/tmp/uploads/a.png"]);
    assert.equal(hello.ok, true);
    assert.equal(posts.length, 1);
    assert.equal(posts[0]!.path, `/api/tasks/${chosen.taskId}/reply`, "发进选中的那个 Bot 的对话");
    assert.deepEqual(posts[0]!.who, principal, "以他的飞书身份");
    assert.deepEqual(posts[0]!.body, { text: "  你好，看下日志  ", clientKey: keyOf(hello.messageId), attachments: ["/tmp/uploads/a.png"] }, "正文 + 凭据 + 附件");
    const row = await rowOf(hello.messageId);
    assert.deepEqual([row.kind, row.state, row.taskId], ["bot", "sent", chosen.taskId]);
    const wait = await waitOf(hello.messageId);
    assert.deepEqual(Object.keys(wait).sort(), ["at", "key"]);
    assert.equal(wait.key, keyOf(hello.messageId), "记下凭据（认发言用），不记正文");
    assert.ok(Date.parse(wait.at) <= Date.now());
    const scope = JSON.parse(row.scope!);
    assert.deepEqual([scope.kind, scope.botId, scope.request, scope.bound], ["bot", chosen.id, true, (await bindingOf(APP, OWNER))!.boundAt], "按进来那一刻盖下 Bot 的授权");

    const plain = await send("没附件");
    assert.deepEqual(posts.at(-1)!.body, { text: "没附件", clientKey: keyOf(plain.messageId) }, "没附件就不带 attachments");
    await relay.poll();
    assert.equal((await rowOf(plain.messageId)).state, "sent", "还没有会话：接着等");

    // Bot 在忙：进了待发送（回复接口把凭据随消息存下，scheduled_messages.client_key）。
    answer = () => ({ ok: true, status: 200, data: { scheduled: true, message: { id: "sm-1" } } });
    const queued = await send("排着的一句");
    await db.insert(scheduledMessages).values({
      id: "sm-1", taskId: chosen.taskId, text: "排着的一句", sendAt: at, status: "pending", createdAt: at, clientKey: keyOf(queued.messageId),
    } as never);
    await age(queued.messageId, 60 * 60_000);
    fake.reset();
    await relay.poll();
    await im.settle();
    assert.equal((await rowOf(queued.messageId)).state, "sent", "还排着：接着等，排了一小时也不算超时");
    assert.equal(fake.sends().length, 0);
    await db.update(scheduledMessages).set({ status: "canceled" }).where(eq(scheduledMessages.id, "sm-1"));
    await relay.poll();
    await im.settle();
    assert.match(repliesTo(queued.messageId).join("\n"), /这句在 Navi 里被撤回了/, "在网页上撤回了：说一声");
    assert.equal((await rowOf(queued.messageId)).state, "replied");

    // 接口明确拒了：说一声、记失败。
    answer = () => ({ ok: false, status: 409, error: "Bot 暂停了", data: {} });
    fake.reset();
    const refused = await send("被拒的一句");
    await im.settle();
    assert.equal(refused.ok, false);
    assert.deepEqual([(await rowOf(refused.messageId)).state, (await rowOf(refused.messageId)).detail], ["failed", "Bot 暂停了"]);
    assert.match(repliesTo(refused.messageId).join("\n"), /没能发给 Bot：Bot 暂停了/);

    // 5xx：可能已经发进去了，说一声、照常等。
    answer = () => ({ ok: false, status: 500, error: "database is locked", data: {} });
    fake.reset();
    const unsure = await send("不确定的一句");
    await im.settle();
    assert.equal(unsure.ok, true);
    assert.equal((await rowOf(unsure.messageId)).state, "sent", "结局不明：照常等");
    assert.match(repliesTo(unsure.messageId).join("\n"), /不确定这句发进 Navi 没有/);
    answer = () => ({ ok: true, status: 200, data: {} });
    // 前面几行不再要：收尾掉，免得后面的轮询把它们一起办了。
    for (const id of [hello.messageId, plain.messageId, unsure.messageId]) await db.update(imInbound).set({ state: "done" }).where(eq(imInbound.id, `msg:${id}`));
  }

  // ── ④ poll：从会话记录里认回复 ────────────────────────────────────────────
  const setStatus = (status: string) => db.update(tasks).set({ status }).where(eq(tasks.id, chosen.taskId));
  {
    const asked = await send("帮我看看构建为什么挂了");
    const turn = new Date(Date.now() + 5).toISOString();
    await writeBotTurn(chosen.taskId, "s-1", turn, [{ user: "帮我看看构建为什么挂了", at: turn, key: keyOf(asked.messageId) }, { agent: "看了一半" }]);

    // 对话还在跑、这一句还没说完：等。
    await setStatus("running");
    fake.reset();
    await relay.poll();
    await im.settle();
    assert.equal((await rowOf(asked.messageId)).state, "sent", "还在说：等");
    assert.equal(fake.sends().length, 0);

    // 对话停下来了：整轮的回复发回来。
    await writeBotTurn(chosen.taskId, "s-1", turn, [{ user: "帮我看看构建为什么挂了", at: turn, key: keyOf(asked.messageId) }, { agent: "看了一半" }, { agent: "是依赖版本不对" }, { end: turn }]);
    await setStatus("done");
    await relay.poll();
    await im.settle();
    assert.deepEqual(repliesTo(asked.messageId), ["看了一半\n是依赖版本不对"], "回在他那条消息下面（接着写的正文是同一段）");
    assert.equal((await rowOf(asked.messageId)).state, "replied");
    const out = (await db.select().from(imOutbox).where(eq(imOutbox.replyTo, asked.messageId))).at(0)!;
    assert.equal(out.subject, "bot:s-1:#1", "按发言的身份（会话 + 记录号）去重");
    assert.deepEqual([JSON.parse(out.scope!).kind, JSON.parse(out.scope!).botId], ["bot", chosen.id], "带着 Bot 的授权");
    await relay.poll();
    await im.settle();
    assert.equal(repliesTo(asked.messageId).length, 1, "了结了不再发");

    // 对话还在跑（在答下一句），这一句的回复已经说完：不用等对话停。
    const early = await send("先问一句");
    const turn2 = new Date(Date.now() + 5).toISOString();
    await writeBotTurn(chosen.taskId, "s-2", turn2, [
      { user: "先问一句", at: turn2, key: keyOf(early.messageId) }, { agent: "先答一句" }, { end: turn2 }, { user: "又来一句", at: new Date(Date.parse(turn2) + 10).toISOString() }, { agent: "正在答" },
    ]);
    await setStatus("running");
    fake.reset();
    await relay.poll();
    await im.settle();
    assert.deepEqual(repliesTo(early.messageId), ["先答一句"], "下一句已经开始：这一句说完了");
    await setStatus("done");

    // 几句排在一起被一轮答掉：认到同一句发言，回复只发一次。
    const one = await send("第一件事");
    const two = await send("第二件事");
    const turn3 = new Date(Date.now() + 5).toISOString();
    await writeBotTurn(chosen.taskId, "s-3", turn3, [{ user: "第一件事\n\n第二件事", at: turn3, keys: [keyOf(one.messageId), keyOf(two.messageId)] }, { agent: "两件一起答了" }, { end: turn3 }]);
    fake.reset();
    await relay.poll();
    await im.settle();
    assert.equal(fake.sends().length, 1, `同一轮的回复只发一次：${JSON.stringify(fake.sends().map((s) => s.path))}`);
    assert.deepEqual([(await rowOf(one.messageId)).state, (await rowOf(two.messageId)).state], ["replied", "replied"]);

    // 太长的截断，附上 Bot 的链接。
    await patchOptions({ publicBaseUrl: "http://mac.tailnet:4317" });
    const big = await send("写一份长报告");
    const turn4 = new Date(Date.now() + 5).toISOString();
    await writeBotTurn(chosen.taskId, "s-4", turn4, [{ user: "写一份长报告", at: turn4, key: keyOf(big.messageId) }, { agent: "字".repeat(3500) }, { end: turn4 }]);
    fake.reset();
    await relay.poll();
    await im.settle();
    const [longReply] = repliesTo(big.messageId);
    assert.ok(longReply!.startsWith(`${"字".repeat(3000)}…`), "截到 3000 字");
    assert.match(longReply!, new RegExp(`完整回复：http://mac\\.tailnet:4317/\\?bot=${chosen.id}`));

    // 认到了发言、Bot 一个字没说：照实说没有回复正文。
    const silent = await send("你在吗");
    const turn5 = new Date(Date.now() + 5).toISOString();
    await writeBotTurn(chosen.taskId, "s-5", turn5, [{ user: "你在吗", at: turn5, key: keyOf(silent.messageId) }, { end: turn5 }]);
    fake.reset();
    await relay.poll();
    await im.settle();
    assert.deepEqual(repliesTo(silent.messageId), ["（这一轮没有回复正文）"]);

    // 两句一模一样的话、分两轮答：各回各的（按凭据认，不按正文）。
    const dupA = await send("同一句");
    const dupB = await send("同一句");
    const turnDup = new Date(Date.now() + 5).toISOString();
    const turnDupB = new Date(Date.parse(turnDup) + 10).toISOString();
    await writeBotTurn(chosen.taskId, "s-dup", turnDup, [
      { user: "同一句", at: turnDup, key: keyOf(dupA.messageId) }, { agent: "第一次的回复" }, { end: turnDup },
      { user: "同一句", at: turnDupB, key: keyOf(dupB.messageId) }, { agent: "第二次的回复" }, { end: turnDupB },
    ]);
    fake.reset();
    await relay.poll();
    await im.settle();
    assert.deepEqual([repliesTo(dupA.messageId), repliesTo(dupB.messageId)], [["第一次的回复"], ["第二次的回复"]], "一模一样的两句各回各的");

    // 网页上恰好说了同一句、Bot 先答了网页那句：不认；飞书这句真被收下了才发它自己的回复。
    const echo = await send("看看日志");
    const turnWeb = new Date(Date.now() + 5).toISOString();
    const turnEcho = new Date(Date.parse(turnWeb) + 10).toISOString();
    const webPart = [{ user: "看看日志", at: turnWeb }, { agent: "网页那句的回复" }, { end: turnWeb }];
    await writeBotTurn(chosen.taskId, "s-web", turnWeb, webPart);
    fake.reset();
    await relay.poll();
    await im.settle();
    assert.equal((await rowOf(echo.messageId)).state, "sent", "网页上同样的话不算这一句");
    assert.equal(fake.sends().length, 0);
    await writeBotTurn(chosen.taskId, "s-web", turnWeb, [...webPart, { user: "看看日志", at: turnEcho, key: keyOf(echo.messageId) }, { agent: "飞书这句的回复" }, { end: turnEcho }]);
    await relay.poll();
    await im.settle();
    assert.deepEqual(repliesTo(echo.messageId), ["飞书这句的回复"]);

    // 引导进一个早就开始了的回合（task-steer.ts）：那条会话的回合起点早于发出时刻，照样认得到。
    await new Promise((resolve) => setTimeout(resolve, 20));
    const turnSteer = new Date().toISOString();
    await writeBotTurn(chosen.taskId, "s-steer", turnSteer, [{ user: "一个长活", at: turnSteer }, { agent: "干着" }]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const steered = await send("顺便看下这个");
    assert.ok((await waitOf(steered.messageId)).at > turnSteer);
    const steerAt = new Date(Date.now() + 5).toISOString();
    await writeBotTurn(chosen.taskId, "s-steer", turnSteer, [
      { user: "一个长活", at: turnSteer }, { agent: "干着" }, { user: "顺便看下这个", at: steerAt, key: keyOf(steered.messageId) }, { agent: "顺手看了" }, { end: steerAt },
    ]);
    fake.reset();
    await relay.poll();
    await im.settle();
    assert.deepEqual(repliesTo(steered.messageId), ["顺手看了"], "引导进在跑回合的那句也认得到");

    // 引导进旧会话、答完之后、轮询看到之前换了执行器（开了一条更新的会话）：收下这句的那条会话既不是最新的、
    // 起点也早于发出时刻，照样找得到（去哪条会话找不按时间挑）。
    await new Promise((resolve) => setTimeout(resolve, 20));
    const turnOld = new Date().toISOString();
    await writeBotTurn(chosen.taskId, "s-old", turnOld, [{ user: "又一个长活", at: turnOld }, { agent: "干着" }]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const switched = await send("插一句再换执行器");
    const switchAt = new Date(Date.now() + 5).toISOString();
    await writeBotTurn(chosen.taskId, "s-old", turnOld, [
      { user: "又一个长活", at: turnOld }, { agent: "干着" }, { user: "插一句再换执行器", at: switchAt, key: keyOf(switched.messageId) }, { agent: "换之前答完的" }, { end: switchAt },
    ]);
    const turnNew = new Date(Date.parse(switchAt) + 10).toISOString();
    await writeBotTurn(chosen.taskId, "s-new", turnNew, [{ user: "换了执行器之后的话", at: turnNew }, { agent: "新执行器说的" }, { end: turnNew }]);
    fake.reset();
    await relay.poll();
    await im.settle();
    assert.deepEqual(repliesTo(switched.messageId), ["换之前答完的"], "换执行器之后：旧会话里已经答完的照样发回来");

    // 时限只管「一直没被收下」：当场投递的从发出算，从待发送送出去的从送出那一刻算。
    const lost = await send("其实没进去的一句");
    const slow = await send("还没轮到的一句");
    answer = () => ({ ok: true, status: 200, data: { scheduled: true, message: { id: "sm-2" } } });
    const drained = await send("排了很久才送出的一句");
    answer = () => ({ ok: true, status: 200, data: {} });
    await db.insert(scheduledMessages).values({
      id: "sm-2", taskId: chosen.taskId, text: "排了很久才送出的一句", sendAt: at, status: "sent", sentAt: new Date().toISOString(),
      createdAt: at, clientKey: keyOf(drained.messageId),
    } as never);
    await age(lost.messageId, 21 * 60_000);
    await age(slow.messageId, 10 * 60_000);
    await age(drained.messageId, 60 * 60_000);
    fake.reset();
    await relay.poll();
    await im.settle();
    assert.match(repliesTo(lost.messageId).join("\n"), /这句好像没发进 Navi/, "发出 20 分钟还没被收下：说一声");
    assert.deepEqual([(await rowOf(slow.messageId)).state, (await rowOf(drained.messageId)).state], ["sent", "sent"], "没到点的、刚从待发送送出去的：接着等");
    await db.update(scheduledMessages).set({ sentAt: new Date(Date.now() - 21 * 60_000).toISOString() }).where(eq(scheduledMessages.id, "sm-2"));
    await relay.poll();
    await im.settle();
    assert.match(repliesTo(drained.messageId).join("\n"), /这句好像没发进 Navi/, "送出 20 分钟还没被收下：说一声");
    await db.update(imInbound).set({ state: "done" }).where(eq(imInbound.id, `msg:${slow.messageId}`));

    // 一行坏了（detail 读不懂）只跳过它自己。
    await db.insert(imInbound).values({
      id: "msg:om_broken", channel: "feishu", appId: APP, openId: OWNER, chatId: "oc_p2p", chatType: "p2p", kind: "bot",
      taskId: chosen.taskId, state: "sent", detail: "{坏", createdAt: at, updatedAt: at,
    } as never);
    const after = await send("坏行后面的一句");
    const turn6 = new Date(Date.now() + 5).toISOString();
    await writeBotTurn(chosen.taskId, "s-6", turn6, [{ user: "坏行后面的一句", at: turn6, key: keyOf(after.messageId) }, { agent: "照常答" }, { end: turn6 }]);
    fake.reset();
    await relay.poll();
    await im.settle();
    assert.deepEqual(repliesTo(after.messageId), ["照常答"], "坏的那一行不挡后面的");
    assert.equal((await rowOf("om_broken")).state, "sent");
    await db.delete(imInbound).where(eq(imInbound.id, "msg:om_broken"));
  }

  // ── ⑤ 出口：Bot 回复的授权 ────────────────────────────────────────────────
  {
    const asked = await send("Bot 删之前的一句");
    const turn = new Date(Date.now() + 5).toISOString();
    await writeBotTurn(chosen.taskId, "s-7", turn, [{ user: "Bot 删之前的一句", at: turn, key: keyOf(asked.messageId) }, { agent: "PRIVATE-BOT-ANSWER" }, { end: turn }]);
    im.sender.stop();
    await relay.poll();
    const row = (await db.select().from(imOutbox).where(and(eq(imOutbox.replyTo, asked.messageId), eq(imOutbox.kind, "reply")))).at(0)!;
    assert.deepEqual(await admit(APP, row, []), { ok: true, titleOnly: false }, "Bot 还在、看得见：放行");
    assert.deepEqual(await admit(APP, { ...row, receiveType: "chat_id", receiveId: "oc_group" }, []), { ok: false, why: "群消息已不发送" }, "发到群里的一律不放行");

    // 还在等回复的一句，Bot 就删了：说一声。
    const pending = await send("删的时候还在等的一句");
    await dropBot(app, chosen.id);
    assert.deepEqual(await admit(APP, row, []), { ok: false, why: "Bot 已删除" }, "Bot 删了：排着的回复不放行");
    fake.reset();
    im.sender.start();
    await relay.poll();
    await im.settle();
    assert.doesNotMatch(fake.sends().map((s) => JSON.stringify(contentOf(s))).join("\n"), /PRIVATE-BOT-ANSWER/, "删了 Bot：回复不发");
    assert.match(repliesTo(pending.messageId).join("\n"), /这个 Bot 已经删掉了/);
    assert.equal((await rowOf(pending.messageId)).state, "replied");

    // 选的那个删了：退回第一个建的；第一个也删了、只剩别人的：一个都没有，回一句先去建。
    assert.equal((await dmBotOf(owner))?.id, first.id, "选的删了：退回第一个建的");
    assert.deepEqual((await call("/api/im/feishu/dm-bot")).json, { botId: first.id });
    await dropBot(app, first.id);
    assert.equal(await dmBotOf(owner), null);
    fake.reset();
    const lonely = await send("没人接");
    await im.settle();
    assert.equal(lonely.ok, false);
    assert.deepEqual(repliesTo(lonely.messageId), [NO_BOT]);
    assert.deepEqual([(await rowOf(lonely.messageId)).state, (await rowOf(lonely.messageId)).detail], ["failed", "no_bot"]);
  }

  // ── ② 续：多人模式下 Bot 私有 ─────────────────────────────────────────────
  {
    const root = join(stage, "root");
    for (const dir of ["alice", "bob"]) mkdirSync(join(root, dir), { recursive: true });
    await mode.setInstanceMode("multi", root);
    const alice = await store.createUser({ name: "alice", role: "member", dirName: "alice", gitName: "A", gitEmail: "a@x", createdBy: null });
    const bob = await store.createUser({ name: "bob", role: "member", dirName: "bob", gitName: "B", gitEmail: "b@x", createdBy: alice.id });
    for (const user of [alice, bob]) await store.updateUser(user.id, { status: "active" });
    const asAlice = { authorization: `Bearer ${await store.resetUserKey(alice.id)}` };
    const asBob = { authorization: `Bearer ${await store.resetUserKey(bob.id)}` };
    const aliceBot = await makeBot(app, "alice 的 Bot", asAlice);
    assert.deepEqual((await call("/api/im/feishu/dm-bot", "GET", undefined, asAlice)).json, { botId: aliceBot.id });
    assert.deepEqual((await call("/api/im/feishu/dm-bot", "GET", undefined, asBob)).json, { botId: null }, "别人的 Bot 不算他的");
    assert.equal((await call("/api/im/feishu/dm-bot", "PUT", { botId: aliceBot.id }, asBob)).status, 400, "选不了别人的 Bot");
    assert.equal(await dmBotOf(ownerKeyOf(bob.id)), null);
  }

  im.relay.stop();
  im.reconciler.stop();
  im.sender.stop();
  console.log("test-im-bot-relay: ok");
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
