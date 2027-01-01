// 「Bot 说完了」一路到手机（docs/bots.md §7「通知」、docs/hub.md 17.5）：真本机 + 真 Hub + 假 APNs，Bot 和它派出去的任务由假 claude
// 真跑（hub-bot-kit.ts）。弹不弹的规则逐条钉在 test-bot-notify.ts，这里钉的是真的回合、真的叫醒走完之后手机上有什么：
//   ① 两条路都通：Hub 有自己的密钥直接发；没有密钥、经中转发。标题是 Bot 名字，正文去掉记号，一个 Bot 归一组，苹果看不到内容；
//   ② 弹：定时到点说了话、自己挂的哨兵有了结果说了话、任务停下来提问 Bot 转来问；
//   ③ 不弹：没说话；任务做完了 Bot 接着复述（任务自己那条照弹）；清空；已经在别处看过的；
//   ④ 断网时说完的，连上以后送一次；这中间看过了就不送；
//      Hub 已经收下、苹果一时不收，这中间看过了、Bot 删了，也不再发（两条路都一样，交的那次答复丢了也一样）；
//   ⑤ 重启不重复；从没有这种通知的版本升上来，以前的回复不补弹，之后的照弹；
//   ⑥ Hub 整个没了，Bot 照样答、桌面照样弹。
//
// 跑法：npm -w server run test:hub-push-bot
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BotView } from "@navi/shared/bot";
import { bearer, cleanup, http, scratch, sleep, sse, startHub, type Hub } from "./hub-test-kit.js";
import { bindLocal, startLocalNavi, writeWebRoot, type LocalNavi } from "./hub-local-kit.js";
import { Between, FakeApns, KEY_ID, p8, phone, TEAM_ID, until, type Pushed } from "./hub-push-kit.js";
import { RELAY_MAIN, RelayClient, RelayFront, relayPki } from "./hub-relay-kit.js";
import { stageAgent } from "./hub-bot-kit.js";

const SECRET = "机密回复";
const token = (seed: string) => Buffer.from(seed.padEnd(32, "-")).toString("hex");
const step = (text: string) => console.log(`✓ ${text}`);
const putKey = async (hub: Hub) => assert.equal((await http(hub.port, "PUT", "/api/hub/push/key", { headers: bearer(hub.adminKey), body: { p8, keyId: KEY_ID, teamId: TEAM_ID } })).status, 200);
const webRoot = join(scratch, "push-bot-web");
writeWebRoot(webRoot, "9.9.9", "push-bot");

/** 一台绑在 `hub` 上的电脑：一个项目、一个 Bot。停了再起用的是同一份数据。 */
async function computer(label: string, hub: Hub) {
  const agent = stageAgent(label);
  const repo = join(scratch, `${label}-repo`);
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "README.md"), label);
  for (const args of [["init", "-q", "-b", "main"], ["add", "."], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]]) execFileSync("git", ["-C", repo, ...args]);
  const boot = () => startLocalNavi(label, webRoot, { env: agent.env });
  let local: LocalNavi = await boot();
  const project: string = (await local.call("POST", "/api/projects", { repoPath: repo, name: "示范项目" })).json().id;
  agent.ready(local.port, project, "修登录页");
  await bindLocal(local, hub.url, (await http(hub.port, "POST", "/api/hub/bind-code", { headers: bearer(hub.memberKey) })).json().code);
  const made = await local.call("POST", "/api/bots", { name: "小助手", executor: { agentType: "claude" } });
  assert.equal(made.status, 201, made.text);
  const bot: BotView = made.json();
  const desktop: any[] = [];
  let close = () => {};
  const listen = () => { close = sse(local.port, "/api/events", {}, (event) => { if (event.type === "task.notify") desktop.push(event); }); };
  listen();
  const query = (data: string, sql: string, ...args: string[]): any[] => {
    const db = new DatabaseSync(join(data, "navi.db"), { timeout: 5_000 });
    try { return /^SELECT/.test(sql) ? db.prepare(sql).all(...args) : [db.prepare(sql).run(...args)]; } finally { db.close(); }
  };
  const rows = (sql: string, ...args: string[]) => query(join(scratch, `${label}-data`), sql, ...args);
  const turns = () => rows("SELECT t.*, n.at AS judged FROM session_turns t LEFT JOIN bot_reply_notices n ON n.turn_id = t.id WHERE t.task_id = ? ORDER BY t.started_at", bot.taskId);
  return {
    bot, desktop, rows, turns, agent, project,
    call: (method: string, path: string, body?: unknown) => local.call(method, path, body),
    async say(...actions: string[]): Promise<void> {
      const sent = await local.call("POST", `/api/tasks/${bot.taskId}/reply`, { text: `⟦${actions.join("\n")}⟧` });
      assert.ok(sent.status < 300, sent.text);
    },
    /** 说过 `count` 轮，而且每一轮弹不弹都定了、要送的也送走了。 */
    judged: (count: number, timeoutMs = 60_000) => until(() => {
      const all = turns();
      return all.length >= count && all.every((turn) => turn.judged) && !rows("SELECT * FROM hub_local_notices").length && !query(hub.data, "SELECT * FROM hub_push_jobs").length;
    }, `第 ${count} 轮判完`, timeoutMs).catch((error) => { throw new Error(`${error.message}\n${JSON.stringify(turns(), null, 1)}\n${local.log().slice(-3_000)}`); }),
    async read(): Promise<void> {
      // 跟对话页报的一样：正文摆到了最后说完的那一轮。
      const through: string = turns().findLast((turn) => turn.ended_at).ended_at;
      const saved = await local.call("PUT", "/api/task-reads", { owner: "", reads: { [bot.taskId]: { event: `bot-seen:${through}`, round: Date.parse(through) } } });
      assert.equal(saved.status, 200, saved.text);
    },
    async stop(): Promise<void> { close(); await local.stop(); },
    async start(): Promise<void> { local = await boot(); agent.ready(local.port, project, "修登录页"); listen(); },
  };
}

const apns = new FakeApns();
const between = new Between();
const front = new RelayFront();
try {
  const origins = { NAVI_TEST_APNS_ORIGINS: await apns.start() };
  const pki = relayPki();
  const [hub, relay] = await Promise.all([
    startHub("push-bot", { publicUrl: await between.start(), env: origins }),
    startHub("push-bot-relay", { publicUrl: `https://${RELAY_MAIN}`, env: origins }),
  ]);
  const own = await startHub("push-bot-own", { env: { NODE_EXTRA_CA_CERTS: pki.ca, NO_PROXY: ".localhost" } });
  between.target = hub.port;
  await putKey(hub);
  await putKey(relay);
  await front.start(pki, relay.port);
  assert.equal((await http(relay.port, "PUT", "/api/hub/push/relay/serving", { headers: bearer(relay.adminKey), body: { on: true } })).status, 200);
  assert.equal((await http(own.port, "PATCH", "/api/hub/push/relay", { headers: bearer(own.adminKey), body: { url: front.url } })).status, 200);
  const register = async (to: Hub, body: object) => {
    const saved = await http(to.port, "POST", "/api/hub/push/devices", { headers: bearer(to.memberKey), body: { environment: "production", name: "iPhone", sealKey: phone.sealKey, ...body } });
    assert.equal(saved.status, 200, saved.text);
  };
  await register(hub, { token: token("direct") });
  const via = await until(async () => (await http(own.port, "GET", "/api/hub/push", { headers: bearer(own.memberKey) })).json().relay, "自建 Hub 找到中转");
  const grant = await new RelayClient(relay.port, apns).grant(token("relayed"), via.hub);
  await register(own, { token: token("relayed"), relay: { url: via.url, grant: grant.grant } });
  const [a, b] = await Promise.all([computer("push-bot-a", hub), computer("push-bot-b", own)]);
  const pushed = (seed = "direct"): Pushed[] => apns.delivered(token(seed)).filter((one) => !one.body.relay);
  const shown = (seed?: string) => pushed(seed).map((one) => one.shown);
  // 头一次全量对账在启动 5 秒后，之前的动静都攒着。
  await sleep(5_500);

  // ① 两条路
  for (const [computerOf, seed] of [[a, "direct"], [b, "relayed"]] as const) {
    await computerOf.say("say 我先看看。", "read", `say **${SECRET}**：改了两处，见 \`login.tsx\`。\\n\\n- 第一处\\n- 第二处`);
    await computerOf.judged(1);
    const [got, ...more] = pushed(seed);
    assert.ok(got && !more.length, `${seed} 收到一条`);
    const { machine, projectId, ...rest } = got.shown;
    assert.deepEqual(rest, {
      title: "小助手", body: `${SECRET}：改了两处，见 login.tsx。第一处`, thread: computerOf.bot.taskId,
      taskId: computerOf.bot.taskId, kind: "bot_reply",
    });
    assert.ok(machine && projectId);
    assert.ok(!JSON.stringify(got.body).includes(SECRET), "苹果看不到内容");
    assert.deepEqual(computerOf.desktop.map((one) => [one.kind, one.title, one.taskId]), [["bot_reply", "小助手", computerOf.bot.taskId]], "桌面也是这一条");
  }
  assert.ok(!front.bodies.some((body) => body.includes(SECRET)), "中转看不到内容");
  step("直接发、经中转发都到：标题是 Bot，正文是动完手以后那段话的开头");

  // ③ 没说话、清空、看过了
  {
    await a.say("read");
    await a.judged(2);
    const cleared = await a.call("POST", `/api/tasks/${a.bot.taskId}/reply`, { text: "/clear" });
    assert.ok(cleared.status < 300, cleared.text);
    await a.say("say 你正看着这一句。");
    await until(() => a.turns().at(-1)?.ended_at && a.turns().length >= 3, "第三轮说完");
    await a.read();
    await a.judged(3);
    assert.equal(a.turns().length, 3, "清空不开回合");
    assert.equal(pushed().length, 1, JSON.stringify(shown()));
    assert.equal(a.desktop.length, 1, "桌面也不弹");
    step("没说话、清空、在别处看过的都不弹");
  }

  // ② 派出去的任务：做完了只有任务那一条，停下来提问的转来问用户要弹
  {
    await a.say("dispatch 《nap 300；say 按钮对齐了。；done》", "say 派出去了。");
    await a.judged(5);
    const tasks = () => shown().slice(1).map((one) => [one.kind, one.title]);
    assert.deepEqual(tasks().filter(([kind]) => kind === "bot_reply"), [["bot_reply", "小助手"]], "只有「派出去了」那一句，复述的不弹");
    assert.deepEqual(tasks().filter(([kind]) => kind !== "bot_reply"), [["accept", "修登录页"]], "任务自己那条照弹");
    const before = pushed().length;
    await a.say("dispatch 《nap 300；ask 按钮用哪个颜色？》", "say 又派了一条。");
    await a.judged(7);
    const after = shown().slice(before);
    assert.deepEqual(after.filter((one) => one.kind === "question").length, 1, "任务停下来提问");
    assert.deepEqual(after.filter((one) => one.kind === "bot_reply").map((one) => one.body), ["又派了一条。", "它停下来问按钮用哪个颜色，红的还是蓝的？"]);
    step("任务做完 Bot 复述不弹第二次，任务提问 Bot 转来问照弹");
  }

  // ② 自己等的事、定时
  {
    const before = pushed().length;
    await a.say("watch 《say 压测跑完了，没有报错。》");
    await a.judged(9);
    assert.deepEqual(shown().slice(before).map((one) => one.body), ["压测跑完了，没有报错。"]);
    await a.say("schedule 《say 早上好，昨晚一切正常。》");
    await a.judged(11, 90_000);
    assert.deepEqual(shown().slice(before + 1).map((one) => [one.kind, one.body]), [["bot_reply", "早上好，昨晚一切正常。"]]);
    step("哨兵有了结果、定时到点，说了话就弹");
  }

  // ④ 断网
  {
    const before = pushed().length;
    between.mode = "down";
    await a.say("say 断网时说的第一句。");
    await until(() => a.turns().length === 12 && a.turns().at(-1)!.judged, "断网时也判完");
    await until(() => a.desktop.at(-1)?.body === "断网时说的第一句。", "桌面照弹");
    await a.read();
    await a.say("say 断网时说的第二句。");
    await until(() => a.turns().length === 13 && a.turns().at(-1)!.judged, "断网时也判完");
    between.mode = "pass";
    await a.judged(13);
    assert.deepEqual(shown().slice(before).map((one) => one.body), ["断网时说的第二句。"], "看过的那一句不送了，没看过的送一次");
    step("断网时说完的，连上以后送一次；中间看过的不送");
  }

  // ④ 之二：Hub 收下了，苹果先不收
  {
    /** 说一句，头一次送苹果答 503；做完那件事苹果好了，看它还发不发。 */
    const held = async (one: typeof a, text: string, act: () => Promise<unknown>) => {
      apns.all = { status: 503, reason: "ServiceUnavailable" };
      const from = apns.got.length;
      await one.say(`say ${text}`);
      await until(() => apns.got.length > from, `「${text}」头一次送`);
      await act();
      await sleep(500);
      apns.all = null;
      await sleep(3_500);
      return [...shown("direct"), ...shown("relayed")].filter((got) => got.body === text).length;
    };
    assert.equal(await held(a, "苹果缓过来再发。", async () => {}), 1, "对照：什么都没做，重试的那次照发");
    assert.equal(await held(a, "直接发，网页上看过了。", () => a.read()), 0);
    assert.equal(await held(b, "经中转，网页上看过了。", () => b.read()), 0);
    between.mode = "lost";
    assert.equal(await held(a, "答复丢了，网页上看过了。", () => a.read()), 0);
    between.mode = "pass";
    await a.judged(16);
    await b.judged(2);
    assert.deepEqual([a, b].map((one) => one.rows("SELECT * FROM hub_local_handed").length), [0, 0], "撤掉的不再记着");
    step("Hub 已经收下、苹果还没收的，在电脑上看过了就不再发");
  }

  // ⑤ 重启、升级
  {
    const before = [pushed().length, a.desktop.length];
    await a.stop();
    await a.start();
    await sleep(13_000);
    assert.deepEqual([pushed().length, a.desktop.length], before, "重启不重复");
    await a.stop();
    a.rows("DROP TABLE bot_reply_notices");
    a.rows("DELETE FROM im_meta WHERE key = 'bot-reply-notify-baselined'");
    await a.start();
    await sleep(13_000);
    assert.deepEqual([pushed().length, a.desktop.length], before, "升级不补弹以前的回复");
    await a.say("say 升级以后的第一句。");
    await a.judged(17);
    assert.deepEqual(shown().slice(before[0]).map((one) => one.body), ["升级以后的第一句。"]);
    step("重启不重复；升级不补弹，之后的照弹");
  }

  // ④ 之三：排着的时候 Bot 删了
  {
    apns.all = { status: 503, reason: "ServiceUnavailable" };
    const from = apns.got.length;
    await a.say("say 删掉之前的最后一句。");
    await until(() => apns.got.length > from, "头一次送");
    const gone = await a.call("DELETE", `/api/bots/${a.bot.id}`);
    assert.equal(gone.status, 200, gone.text);
    await sleep(500);
    apns.all = null;
    await sleep(3_500);
    assert.ok(!shown().some((one) => one.body === "删掉之前的最后一句。"), "Bot 删了，排着的不再发");
    step("Bot 删了，Hub 那边排着的不再发");
  }

  // ⑥ 推送出问题不连累 Bot
  {
    await own.stop();
    await b.say("say Hub 不在也照答。");
    await until(() => b.turns().length === 3 && b.turns().at(-1)!.judged, "照常判完");
    assert.equal(b.turns().at(-1)!.outcome, "completed");
    await until(() => b.desktop.at(-1)?.body === "Hub 不在也照答。", "桌面照弹");
    assert.equal((await b.call("GET", `/api/tasks/${b.bot.taskId}`)).json().status, "done");
    step("Hub 整个没了，Bot 照答，桌面照弹");
  }
  await a.stop();
  await b.stop();
} finally {
  front.stop();
  between.stop();
  await apns.down().catch(() => {});
  cleanup();
}
process.exit(0);
