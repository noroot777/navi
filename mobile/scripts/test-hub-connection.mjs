// 手机经 Hub 连接（docs/hub.md 6.5、第 8 节）。跑：cd mobile && npm run test:hub-connection
// 钉住：Hub 地址只收 https（回环、内网、Tailscale、.local 的 http 放过），key 不往公网明文发；auth/state 说的
// 是 Hub（多人 + 各自电脑上干活）才算 Hub；只有带 hubOffline 的 503 才是「你的 Navi 不在线」，形状不对的字段
// 不往下带；那一句的措辞（没绑定 / 上次在线时间和版本 / 没有时间）和时间按本地时区、跨年带年份；
// api.ts 在请求那一处认出它、点亮顶上那一句，拉取成功时清掉；连法存在 navi.connection。
// 先不带 key 探明地址实际是什么、过了 https 才发 key 在 test-connect.mjs。审查第 1 轮补钉：连接有代次，
// 换连接当场清掉上一台的缓存，上一代的应答、同一代里被更晚发出的盖过的应答都写不进状态。
// 审查第 2 轮补钉：走当前连接的请求只有 request.ts 那一个出口，正文读完才核对连接还是不是这一代（头到了、正文
// 还在路上时换了连接，读完的旧结果不交给调用点，成功、失败、离线、断网都一样），拿假 fetch 跑真代码。
process.env.TZ = "Asia/Shanghai";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  formatSeenAt,
  hubOfflineOf,
  hubOfflineText,
  hubUrlProblem,
  isConnectionKind,
  kindOfState,
  HubOfflineError,
} from "../src/lib/connection.ts";
import { STORED_KEYS } from "../src/lib/storedKeys.ts";
import { claim, isCurrent, issueTicket, nextEpoch, StaleConnectionError } from "../src/lib/freshness.ts";
import { answerWithin, ApiError, createCall } from "../src/lib/request.ts";

// —— Hub 地址 ——
assert.equal(hubUrlProblem("https://navi.example.com"), null);
assert.equal(hubUrlProblem("https://navi.example.com:8443"), null);
for (const local of ["http://localhost:4400", "http://127.0.0.1:4400", "http://192.168.1.20", "http://10.0.0.5", "http://172.20.1.1", "http://100.101.102.103", "http://mac.local:4400", "http://[::1]:4400"]) {
  assert.equal(hubUrlProblem(local), null, `${local} 不出这张网，放过`);
}
for (const pub of ["http://navi.example.com", "http://8.8.8.8", "http://172.32.0.1", "http://100.128.0.1", "http://192.169.0.1"]) {
  assert.match(hubUrlProblem(pub) ?? "", /https/, `${pub} 是公网明文，拒`);
}
assert.ok(hubUrlProblem("ftp://navi.example.com"));
assert.ok(hubUrlProblem("不是地址"));

// —— 这台是什么 ——
assert.equal(kindOfState({ mode: "multi", workplace: "local" }), "hub");
assert.equal(kindOfState({ mode: "multi", workplace: "server" }), "direct");
assert.equal(kindOfState({ mode: "single", workplace: "server" }), "direct");
assert.equal(kindOfState({ mode: "multi" }), "direct", "老版本没有 workplace：不是 Hub");
assert.ok(isConnectionKind("hub") && isConnectionKind("direct"));
assert.ok(!isConnectionKind("") && !isConnectionKind(null) && !isConnectionKind("Hub"));

// —— 「你的 Navi 不在线」 ——
const offline = { error: "你的 Navi 不在线", hubOffline: true, bound: true, lastSeen: { at: "2026-12-21T08:07:00.000Z", version: "0.3.12" } };
assert.deepEqual(hubOfflineOf(503, offline), offline);
assert.equal(hubOfflineOf(502, offline), null, "只认 503");
assert.equal(hubOfflineOf(503, { error: "starting" }), null, "直连的本机还在启动：不是 Hub 的离线");
assert.equal(hubOfflineOf(503, null), null);
assert.equal(hubOfflineOf(503, "hubOffline"), null);
assert.deepEqual(
  hubOfflineOf(503, { hubOffline: true, lastSeen: { at: 42, version: 1 } }),
  { error: "", hubOffline: true, bound: true, lastSeen: null },
  "形状不对的字段不往下带；没说 bound=false 就按绑着",
);
assert.deepEqual(
  hubOfflineOf(503, { hubOffline: true, bound: false, lastSeen: { at: "2026-12-21T08:07:00.000Z", version: 3 } })?.lastSeen,
  { at: "2026-12-21T08:07:00.000Z", version: null },
);

const now = new Date("2026-12-22T10:00:00+08:00");
assert.equal(formatSeenAt("2026-12-21T08:07:00.000Z", now), "12-21 16:07", "按本地时区");
assert.equal(formatSeenAt("2025-12-31T15:30:00.000Z", now), "2025-12-31 23:30", "跨年带年份");
assert.equal(formatSeenAt("昨天", now), null);

assert.equal(
  hubOfflineText(offline, now),
  "你的 Navi 不在线，上次在线是 12-21 16:07（版本 0.3.12）。在自己电脑上打开 Navi，它会自动连回来",
);
assert.equal(
  hubOfflineText({ ...offline, lastSeen: { at: offline.lastSeen.at, version: null } }, now),
  "你的 Navi 不在线，上次在线是 12-21 16:07。在自己电脑上打开 Navi，它会自动连回来",
);
assert.equal(hubOfflineText({ ...offline, lastSeen: null }, now), "你的 Navi 不在线。在自己电脑上打开 Navi，它会自动连回来");
assert.match(hubOfflineText({ ...offline, bound: false, lastSeen: null }, now), /^你的账号还没绑定本机：.*「设置 → Hub」$/);
const error = new HubOfflineError(offline);
assert.ok(error instanceof Error);
assert.equal(error.body, offline);
assert.match(error.message, /^你的 Navi 不在线/, "弹窗里直接给人看的就是那一句");

// —— 应答能不能写进当前状态 ——
{
  const older = issueTicket();
  const newer = issueTicket();
  assert.ok(claim("list", newer), "更晚发出的先回来：写");
  assert.ok(!claim("list", older), "先发后到的旧结果：不盖掉更新的");
  assert.ok(claim("hub", older), "各类状态各算各的");
  assert.ok(claim("hub", older), "同一张票再写同一类不拦（同一轮里先后写几样）");

  const beforeSwitch = issueTicket();
  nextEpoch();
  assert.ok(!isCurrent(beforeSwitch), "换了连接，之前发出的票作废");
  assert.ok(!claim("list", beforeSwitch) && !claim("hub", beforeSwitch), "上一代的成功、离线都写不进来");
  const after = issueTicket();
  assert.ok(isCurrent(after) && claim("list", after) && claim("hub", after));
  assert.match(new StaleConnectionError().message, /连接已经换了/);
}

// —— 唯一出口：正文读完才交付 ——
{
  // 直连：没有编号，也不会撞上「是哪一台」。经 Hub 分台数的那些在 test-hub-machines.mjs。
  const direct = { machineId: () => null, machineName: () => null, onMachineProblem: () => assert.fail("直连不该有") };
  // 假 fetch：响应头立刻到，正文等 release() 才到（审查第 2 轮复现的就是这个时序）。
  const pending = [];
  const offlines = [];
  const seen = [];
  const call = createCall({
    fetch: async (url, init) => {
      seen.push({ url, auth: init.headers.authorization });
      const reply = pending.shift() ?? { status: 200, body: "{}" };
      let release;
      const arrived = new Promise((resolve) => { release = resolve; });
      reply.release = () => release(reply.body);
      return { status: reply.status, ok: reply.status >= 200 && reply.status < 300, text: () => reply.hold ? arrived : Promise.resolve(reply.body) };
    },
    base: () => "http://navi.test",
    authHeader: () => ({ authorization: "Bearer k" }),
    ...direct,
    onHubOffline: (body) => offlines.push(body),
  });
  const queue = (reply) => { pending.push(reply); return reply; };
  const settle = (promise) => promise.then((value) => ({ value }), (error) => ({ error }));
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  queue({ status: 200, body: '{"id":"p1"}' });
  assert.deepEqual(await call("/projects", { method: "POST" }), { id: "p1" });
  assert.deepEqual(seen.at(-1), { url: "http://navi.test/api/projects", auth: "Bearer k" });
  queue({ status: 200, body: "会话正文" });
  assert.equal(await call("/sessions/s/output", undefined, "text"), "会话正文");

  // 头到了、正文还在路上时换了连接：读完的成功、失败、离线都不交。
  for (const [status, body] of [[200, '{"id":"old"}'], [403, '{"error":"no"}'], [503, JSON.stringify(offline)]]) {
    const reply = queue({ status, body, hold: true });
    const result = settle(call("/projects", { method: "POST" }));
    await tick();
    nextEpoch();
    reply.release();
    const { value, error } = await result;
    assert.equal(value, undefined, `${status}：旧连接的结果不交给调用点`);
    assert.ok(error instanceof StaleConnectionError, `${status}：调用点拿到的只有「连接已经换了」`);
    assert.equal(error.delivered, status === 200, "那一台收没收下说得清：草稿留不留靠它");
  }
  assert.deepEqual(offlines, [], "旧连接的离线不点亮新连接的横幅");

  // 断网这类出错同样：发出时是上一代，就不交原样的错。
  {
    const call2 = createCall({
      fetch: async () => { nextEpoch(); throw new TypeError("Network request failed"); },
      base: () => "http://navi.test", authHeader: () => ({}), ...direct, onHubOffline: () => {},
    });
    const { error } = await settle(call2("/tasks"));
    assert.ok(error instanceof StaleConnectionError);
    const call3 = createCall({
      fetch: async () => { throw new TypeError("Network request failed"); },
      base: () => "http://navi.test", authHeader: () => ({}), ...direct, onHubOffline: () => {},
    });
    assert.ok((await settle(call3("/tasks"))).error instanceof TypeError, "还是这一代：原样交出");
  }

  // 还是这一代：错照常交，消息取服务端那一句；Hub 离线点亮横幅、给能看的那一句。
  queue({ status: 403, body: '{"error":"经 Hub 访问时不提供：终端","notViaHub":true}' });
  const denied = (await settle(call("/projects/p/terminal/sessions"))).error;
  assert.ok(denied instanceof ApiError);
  assert.equal(denied.status, 403);
  assert.equal(denied.message, "经 Hub 访问时不提供：终端");
  assert.equal(denied.body.notViaHub, true);
  queue({ status: 500, body: "boom" });
  assert.equal((await settle(call("/x"))).error.message, "500 boom", "不是 JSON：原文照给");
  queue({ status: 503, body: "starting" });
  assert.ok((await settle(call("/x"))).error instanceof ApiError, "不是 Hub 的 503：普通的错");
  queue({ status: 503, body: JSON.stringify(offline) });
  const off = (await settle(call("/tasks"))).error;
  assert.ok(off instanceof HubOfflineError);
  assert.equal(offlines.length, 1);
  queue({ status: 403, body: "{}" });
  assert.ok((await settle(call("/sessions/s/output", undefined, "text"))).error instanceof ApiError, "会话正文不把报错当内容");
}

// —— 接线 ——
// —— 等多久 ——
// 没有回音、头到了正文再也不来，都要放手；正文慢慢来的长会话不受头那一段的时限管。
{
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const never = new Promise(() => {});
  let aborted = 0;
  const watch = (signal) => signal.addEventListener("abort", () => { aborted++; });
  const reply = (text) => ({ status: 200, ok: true, text });
  await assert.rejects(answerWithin(20, 20, (signal) => { watch(signal); return never; }), /timed out/);
  await assert.rejects(answerWithin(20, 20, async (signal) => { watch(signal); return reply(() => never); }), /timed out/, "头到了，正文卡住");
  assert.equal(aborted, 2, "放手的同时把连接也掐断");
  const slow = await answerWithin(20, 2_000, async (signal) => { watch(signal); return reply(() => wait(80).then(() => "长会话")); });
  assert.equal(await slow.text(), "长会话");
  await assert.rejects(answerWithin(20, 20, async () => { throw new TypeError("Network request failed"); }), /failed/);
  await wait(40);
  assert.equal(aborted, 2, "读完了的不再掐");
}

const api = readFileSync(new URL("../src/lib/api.ts", import.meta.url), "utf8");
assert.match(api, /const deps: CallDeps = \{[\s\S]{0,800}onHubOffline: \(offline\) => useStore\.getState\(\)\.setHubOffline\(offline\)/);
assert.match(api, /sessionOutput:[\s\S]{0,80}call\(`\/sessions\/\$\{id\}\/output`, undefined, "text"\)/);
assert.doesNotMatch(api, /\breq\(|\.then\(\(r\) =>/, "当前连接的请求只走 call 一个出口");
for (const m of api.matchAll(/fetch\(`\$\{([^}]*)\}/g)) {
  assert.match(m[1], /^url\.replace/, `直接 fetch 的只有保存之前显式传地址的探针：${m[1]}`);
}
const data = readFileSync(new URL("../src/lib/data.ts", import.meta.url), "utf8");
assert.match(data, /setLink\(null\);\s*if \(claim\("hub", ticket\)\) st\.setHubOffline\(null\)/, "拉取成功就清掉");
assert.match(data, /if \(!claim\("list", ticket\)\) return;/, "过期或被盖过的一轮什么都不写");
assert.match(data, /const saved = switchConnection\(next\);\s*useStore\.getState\(\)\.resetConnection\(\);/, "换连接先开新的一代、清缓存，再等落盘");
const projectNew = readFileSync(new URL("../src/app/project-new.tsx", import.meta.url), "utf8");
assert.match(projectNew, /upsertProject\(created\)/);
assert.doesNotMatch(projectNew, /setProjects\(/, "新建项目只追加这一个，不拿打开时的快照整份写回");
const store = readFileSync(new URL("../src/lib/store.ts", import.meta.url), "utf8");
assert.match(store, /const CLEARED = \{\s*online: false, hubOffline: null, projects: \[\], projectId: null, tasks: \[\], groups: \[\],/);
assert.match(store, /resetConnection: \(next\) => set\(\(s\) => \(\{ \.\.\.CLEARED, \.\.\.next,/);
assert.deepEqual(STORED_KEYS.connection, { current: "navi.connection", legacy: [] });
const config = readFileSync(new URL("../src/lib/config.ts", import.meta.url), "utf8");
assert.match(config, /readStoredKey\(AsyncStorage, STORED_KEYS\.connection\)/);
assert.doesNotMatch(config, /export async function set(BaseURL|ApiKey|Connection)\b/, "config 只留 switchConnection 一个写口");
const layout = readFileSync(new URL("../src/app/_layout.tsx", import.meta.url), "utf8");
assert.match(layout, /loadConnection\(\)/, "开屏和地址、key 一起读进内存");

console.log("PASS hub connection: https-only Hub address, Hub detection, 'your Navi is offline' parsing and wording, per-connection epochs, and a single request exit that drops results whose body finished after the connection changed");
