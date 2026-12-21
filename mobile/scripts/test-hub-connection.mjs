// 手机经 Hub 连接（docs/hub.md 6.5、第 8 节）。跑：cd mobile && npm run test:hub-connection
// 钉住：Hub 地址只收 https（回环、内网、Tailscale、.local 的 http 放过），key 不往公网明文发；auth/state 说的
// 是 Hub（多人 + 各自电脑上干活）才算 Hub；只有带 hubOffline 的 503 才是「你的 Navi 不在线」，形状不对的字段
// 不往下带；那一句的措辞（没绑定 / 上次在线时间和版本 / 没有时间）和时间按本地时区、跨年带年份；
// api.ts 在请求那一处认出它、点亮顶上那一句，拉取成功时清掉；连法存在 navi.connection。
// 审查第 1 轮补钉：保存时先不带 key 探明地址实际是什么、过了 https 才发 key（按钮选的不作数）；连接有代次，
// 换连接当场清掉上一台的缓存，上一代的应答、同一代里被更晚发出的盖过的应答都写不进状态。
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

// —— 接线 ——
const api = readFileSync(new URL("../src/lib/api.ts", import.meta.url), "utf8");
assert.match(api, /hubOfflineOf\(r\.status, await r\.clone\(\)\.json\(\)/, "请求那一处认 503，不吃掉调用点要读的正文");
assert.match(api, /setHubOffline\(offline\)[\s\S]{0,40}throw new HubOfflineError\(offline\)/);
assert.match(api, /sessionOutput:[\s\S]{0,120}r\.ok \? r\.text\(\) : j\(r\)/, "会话正文不把报错当内容");
const data = readFileSync(new URL("../src/lib/data.ts", import.meta.url), "utf8");
assert.match(data, /setOnline\(true\);\s*if \(claim\("hub", ticket\)\) st\.setHubOffline\(null\)/, "拉取成功就清掉");
assert.match(data, /if \(!claim\("list", ticket\)\) return;/, "过期或被盖过的一轮什么都不写");
assert.match(data, /const saved = switchConnection\(next\);\s*useStore\.getState\(\)\.resetConnection\(\);/, "换连接先开新的一代、清缓存，再等落盘");
assert.match(api, /if \(!isCurrent\(ticket\)\) throw new StaleConnectionError\(\)/, "上一代的应答在请求层就作废");
assert.match(api, /if \(claim\("hub", ticket\)\) useStore\.getState\(\)\.setHubOffline\(offline\)/);
const store = readFileSync(new URL("../src/lib/store.ts", import.meta.url), "utf8");
assert.match(store, /resetConnection: \(\) => set\(\{ online: false, hubOffline: null, projects: \[\], projectId: null, tasks: \[\], groups: \[\] \}\)/);
const settings = readFileSync(new URL("../src/app/settings.tsx", import.meta.url), "utf8");
const anonAt = settings.indexOf('api.authState(v, "")');
const keyedAt = settings.indexOf("api.authState(v, key.trim())");
const httpsAt = settings.indexOf("hubUrlProblem(v)");
assert.ok(anonAt > 0 && httpsAt > anonAt && keyedAt > httpsAt, "保存：先不带 key 探明类型，过了 https 才发 key");
assert.match(settings.slice(anonAt, keyedAt), /if \(actual !== kind\)[\s\S]*return;/, "选的和实际不符：key 不发就停");
assert.doesNotMatch(settings, /setBaseURL|setApiKey|setConnection/, "地址、key、连法只经 connectTo 一起换");
assert.deepEqual(STORED_KEYS.connection, { current: "navi.connection", legacy: [] });
const config = readFileSync(new URL("../src/lib/config.ts", import.meta.url), "utf8");
assert.match(config, /readStoredKey\(AsyncStorage, STORED_KEYS\.connection\)/);
assert.doesNotMatch(config, /export async function set(BaseURL|ApiKey|Connection)\b/, "config 只留 switchConnection 一个写口");
const layout = readFileSync(new URL("../src/app/_layout.tsx", import.meta.url), "utf8");
assert.match(layout, /loadConnection\(\)/, "开屏和地址、key 一起读进内存");

console.log("PASS hub connection: https-only Hub address checked before the key is sent, Hub detection, 'your Navi is offline' parsing and wording, per-connection epochs and stale-response rejection");
