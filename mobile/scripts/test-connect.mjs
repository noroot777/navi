// 连上一台 Navi 的每一步（lib/address.ts、lib/connect.ts、lib/links.ts 指的文件）。跑：cd mobile && npm run test:connect
// 钉住：人随手写的地址认得出、试哪几个网址；先不带 key 问清那是什么；公网明文的 Hub 走不到填 key 那一步、也发不出 key；
// 自用的电脑走配对、多人的和 Hub 走 key；存着的凭证还认就不重新配对；二维码的码用过了退回递申请；局域网地址头一次
// 被系统拦住时等一会儿再试；连不上、不是 Navi、没设置好各说各的。
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { hostLabel, isPrivateHost, readAddress, unreachableText } from "../src/lib/address.ts";
import { ConnectError, knock, sendsInClear, submitKey } from "../src/lib/connect.ts";
import { ApiError } from "../src/lib/request.ts";

// —— 地址 ——
const urls = (text) => readAddress(text)?.urls ?? null;
assert.deepEqual(urls("192.168.1.5"), ["http://192.168.1.5:4317"]);
assert.deepEqual(urls(" 100.92.1.2 "), ["http://100.92.1.2:4317"], "Tailscale 地址");
assert.deepEqual(urls("mac-mini"), ["http://mac-mini:4317"], "MagicDNS 的机器名");
assert.deepEqual(urls("mac.local"), ["http://mac.local:4317"]);
assert.deepEqual(urls("192.168.1.5:8080"), ["http://192.168.1.5:8080", "https://192.168.1.5:8080"], "写了端口就只试那个端口");
assert.deepEqual(urls("192。168。1。5：8080"), ["http://192.168.1.5:8080", "https://192.168.1.5:8080"], "中文键盘的标点");
assert.deepEqual(urls("mac.tail1234.ts.net"), ["https://mac.tail1234.ts.net", "http://mac.tail1234.ts.net:4317"], "先试 tailscale serve");
assert.deepEqual(urls("navi.example.com"), ["https://navi.example.com"], "公网名字没写协议：只试 https");
assert.deepEqual(urls("https://navi.example.com/some/page?x=1"), ["https://navi.example.com"], "从浏览器里抄来的整条");
assert.deepEqual(urls("http://192.168.1.5"), ["http://192.168.1.5", "http://192.168.1.5:4317"]);
assert.deepEqual(urls("100.92.1.2:80"), ["http://100.92.1.2:80", "https://100.92.1.2:80"], "写明 80 也是写了端口，不改去试 4317");
assert.deepEqual(urls("http://100.92.1.2:80/x"), ["http://100.92.1.2:80"]);
assert.deepEqual(urls("http://100.92.1.2/a:80"), ["http://100.92.1.2", "http://100.92.1.2:4317"], "路径里的不算");
assert.deepEqual(urls("[fd7a:115c:a1e0::1]:4317"), ["http://[fd7a:115c:a1e0::1]:4317", "https://[fd7a:115c:a1e0::1]:4317"], "Tailscale 的 IPv6");
assert.deepEqual(urls("[fe80::80]"), ["http://[fe80::80]:4317"]);
assert.deepEqual(urls("[2606:4700::1111]"), ["https://[2606:4700::1111]"], "公网的 IPv6");
assert.deepEqual(readAddress("http://192.168.1.5:4317/?pair=abc"), { urls: ["http://192.168.1.5:4317"], pairCode: "abc" });
for (const bad of ["", "   ", "你好 世界", "ftp://192.168.1.5", "http://", "WIFI:S:home;;"]) assert.equal(readAddress(bad), null, `「${bad}」不是地址`);

assert.equal(hostLabel("http://192.168.1.5:4317"), "192.168.1.5", "默认端口不报");
assert.equal(hostLabel("http://192.168.1.5:8080"), "192.168.1.5:8080");
for (const host of ["10.0.0.1", "172.16.0.1", "172.31.9.9", "192.168.0.1", "100.64.0.1", "100.127.0.1", "mac", "mac.local", "mac.tail1.ts.net", "[::1]", "[fd7a:115c:a1e0::1]", "[fd12:3456::1]", "[fc00::1]", "[fe80::1]"]) {
  assert.ok(isPrivateHost(host), `${host} 不出这张网`);
}
for (const host of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "navi.example.com", "[2606:4700::1111]", "fdroid.example.com"]) assert.ok(!isPrivateHost(host), `${host} 在公网上`);
assert.ok(sendsInClear("http://navi.example.com") && !sendsInClear("https://navi.example.com") && !sendsInClear("http://100.92.1.2:4317"));
assert.match(unreachableText("http://127.0.0.1:4317"), /手机自己/);
assert.match(unreachableText("http://100.92.1.2:4317"), /Tailscale/);
assert.match(unreachableText("http://192.168.1.5:4317"), /同一个网络.*本地网络/);
assert.doesNotMatch(unreachableText("https://navi.example.com"), /Tailscale|同一个网络/);

// —— 找到它、看它怎么认人 ——
const SINGLE = { mode: "single", workplace: "server", needsSetup: false, needsAccessKey: true, user: null };
const MULTI = { mode: "multi", workplace: "server", needsSetup: false, needsAccessKey: false, user: null };
const HUB = { ...MULTI, workplace: "local" };
const ME = { id: "u1", name: "我", role: "admin" };
const TICKET = { ticket: "t1", code: "0667" };

/** 假的一端：`hosts` 是网址 → 不带 key 时的状态（或者函数）；`keys` 是认的 key。 */
function world(hosts, { keys = [], codes = [] } = {}) {
  const asked = [];
  return {
    asked,
    async authState(url, key) {
      asked.push(key ? `${url} +key` : url);
      const found = hosts[url];
      const state = typeof found === "function" ? found() : found;
      if (state === undefined) throw new TypeError("Network request failed");
      if (state instanceof Error) throw state;
      if (!keys.includes(key)) return state;
      return state.mode === "multi" ? { ...state, user: ME } : { ...state, needsAccessKey: false };
    },
    async pairOpen(url) { asked.push(`${url} pair`); return TICKET; },
    async pairRedeem(url, code) {
      asked.push(`${url} redeem`);
      if (!codes.includes(code)) throw new ApiError(410, "码已经用过了", null);
      return { token: "tok" };
    },
  };
}
const go = (api, text, saved = null) => knock(api, readAddress(text), saved, 0);
const says = (promise, pattern, why) => assert.rejects(promise, (error) => {
  assert.ok(error instanceof ConnectError, `${why ?? ""} ${error}`);
  assert.match(error.message, pattern, why);
  return true;
});
const MAC = "http://192.168.1.5:4317";
const HUB_URL = "https://navi.example.com";

{
  const api = world({ [MAC]: SINGLE });
  assert.deepEqual(await go(api, "192.168.1.5"), { kind: "pair", url: MAC, ticket: TICKET }, "自用的电脑：递申请，等那边点允许");
  assert.deepEqual(api.asked, [MAC, `${MAC} pair`]);
}
assert.deepEqual(
  await go(world({ [MAC]: { ...SINGLE, needsAccessKey: false } }), "192.168.1.5"),
  { kind: "connected", url: MAC, credential: "", via: "direct" },
  "不要凭证的直接连上",
);
assert.deepEqual(await go(world({ [MAC]: MULTI }), "192.168.1.5"), { kind: "key", url: MAC, ask: "user" });
assert.deepEqual(await go(world({ [HUB_URL]: HUB }), "navi.example.com"), { kind: "key", url: HUB_URL, ask: "hub" });

// 二维码：码还能用就直接进；用过了退回递申请。
assert.deepEqual(
  await go(world({ [MAC]: SINGLE }, { codes: ["abc"] }), `${MAC}/?pair=abc`),
  { kind: "connected", url: MAC, credential: "tok", via: "direct" },
);
assert.equal((await go(world({ [MAC]: SINGLE }), `${MAC}/?pair=old`)).kind, "pair");

// 存着的凭证：同一个地址、那边还认才接着用；换了地址不把上一台的凭证发过去。
{
  const saved = { url: MAC, key: "tok" };
  assert.deepEqual(await go(world({ [MAC]: SINGLE }, { keys: ["tok"] }), "192.168.1.5", saved), { kind: "connected", url: MAC, credential: "tok", via: "direct" });
  assert.equal((await go(world({ [MAC]: SINGLE }), "192.168.1.5", saved)).kind, "pair", "被移除了：重新配对");
  const other = world({ "http://192.168.1.6:4317": SINGLE }, { keys: ["tok"] });
  assert.equal((await go(other, "192.168.1.6", saved)).kind, "pair");
  assert.ok(!other.asked.some((line) => line.endsWith("+key")), "上一台的凭证没发给别人");
}

// 公网明文的 Hub：不让走到填 key 那一步，绕过来直接交 key 也发不出去。
{
  const api = world({ "http://navi.example.com:4400": HUB }, { keys: ["k"] });
  await says(go(api, "http://navi.example.com:4400"), /https/);
  await says(submitKey(api, "http://navi.example.com:4400", "hub", "k"), /https/);
  assert.deepEqual(api.asked, ["http://navi.example.com:4400"], "一次都没带 key");
}

// 说不清的几种，各说各的。
await says(go(world({}), "192.168.1.5"), /^连不上 192\.168\.1\.5/);
await says(go(world({ [MAC]: new ApiError(404, "404", null) }), "192.168.1.5"), /不是 Navi/);
await says(go(world({ [MAC]: new SyntaxError("Unexpected token <") }), "192.168.1.5"), /不是 Navi/);
await says(go(world({ [MAC]: { hello: "world" } }), "192.168.1.5"), /不是 Navi/);
await says(go(world({ [MAC]: { ...SINGLE, needsSetup: true } }), "192.168.1.5"), /还没设置好/);

// 几个网址一起试，一个连不上不碍着另一个。
assert.equal((await go(world({ "http://mac.tail1.ts.net:4317": SINGLE }), "mac.tail1.ts.net")).url, "http://mac.tail1.ts.net:4317");

// 局域网头一次访问被系统拦着：等到放行为止再试；公网和 Tailscale 的地址不等。
{
  let calls = 0;
  const api = world({ [MAC]: () => (++calls < 3 ? new TypeError("Network request failed") : SINGLE) });
  assert.equal((await knock(api, readAddress("192.168.1.5"), null, 5_000)).kind, "pair");
  assert.equal(calls, 3);
  for (const text of ["navi.example.com", "100.92.1.2"]) {
    const started = Date.now();
    await says(knock(world({}), readAddress(text), null), /连不上/);
    assert.ok(Date.now() - started < 500, `${text} 当场说`);
  }
}

// —— 填了 key ——
assert.deepEqual(await submitKey(world({ [HUB_URL]: HUB }, { keys: ["k"] }), HUB_URL, "hub", "k"), { kind: "connected", url: HUB_URL, credential: "k", via: "hub" });
assert.deepEqual(await submitKey(world({ [MAC]: SINGLE }, { keys: ["k"] }), MAC, "access", "k"), { kind: "connected", url: MAC, credential: "k", via: "direct" });
await says(submitKey(world({ [HUB_URL]: HUB }), HUB_URL, "hub", "bad"), /key 不对.*Hub 的管理员/);
await says(submitKey(world({ [MAC]: SINGLE }), MAC, "access", "bad"), /访问密钥不对/);
await says(submitKey(world({}), MAC, "user", "k"), /^连不上/);

// —— 界面那几处 ——
const page = readFileSync(new URL("../src/app/connect.tsx", import.meta.url), "utf8");
assert.doesNotMatch(page, /authState|setBaseURL|setApiKey/, "怎么判只在 connect.ts，换连接只经 connectTo");
const links = readFileSync(new URL("../src/lib/links.ts", import.meta.url), "utf8");
const doc = /\/blob\/main\/(ios\/[^"]+)/.exec(links)?.[1];
assert.ok(doc && existsSync(new URL(`../../${doc}`, import.meta.url)), "「隐私说明」点得开");

console.log("PASS connect: typed addresses, probing without a key, pairing vs keys, plaintext Hub refused before any key leaves, saved credentials only go back to the same address, and each failure says its own reason");
