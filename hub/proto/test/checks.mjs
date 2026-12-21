// 功能检查,在 client 容器里跑:node test/checks.mjs <步骤> ...。每条结果一行 JSON。
import { createHash, randomBytes } from "node:crypto";
import { get, HUB, login, now, sse } from "./lib.mjs";

const [step, ...args] = process.argv.slice(2);
let failed = 0;
const report = (check, pass, detail) => {
  if (!pass) failed++;
  console.log(JSON.stringify({ check, pass, ...(detail === undefined ? {} : { detail }) }));
};
const title = (html) => /<title>([^<]*)<\/title>/.exec(html)?.[1] ?? html.slice(0, 80);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function sseLatency(cookie, path, n, base) {
  return await new Promise((resolve) => {
    const delays = [];
    const t0 = now();
    const stop = sse(cookie, path, (d) => {
      delays.push(now() - d.ts);
      if (delays.length >= n) { stop(); resolve({ delays, ms: now() - t0 }); }
    }, (why) => resolve({ delays, why }), base);
  });
}

const steps = {
  // 拿绑定码:登录 Hub → 一次性码。本机拿它去 /_hub/bind。
  async "bind-code"([key]) {
    const cookie = await login(key);
    const r = await get(cookie, "/_hub/bind-code", { method: "POST" });
    console.log((await r.json()).code);
  },

  async basic([aliceKey, bobKey]) {
    const anon = await fetch(`${HUB}/api/health`);
    report("未登录访问 /api 被挡", anon.status === 401, anon.status);
    const cookie = await login(aliceKey);
    const h = await (await get(cookie, "/api/health")).json();
    report("经 nginx 443 → Hub → 隧道 → 本机", h.ok === true && h.version === "0.3.11", { version: h.version, transport: h.hubTunnel.transport });
    report("443 上走的是 HTTP/1.1 Upgrade 通道", h.hubTunnel.transport === "upgrade", h.hubTunnel.transport);

    const page = await get(cookie, "/");
    const html = await page.text();
    report("页面按本机版本发(0.3.11)", page.status === 200 && title(html) === "Navi 0.3.11", { status: page.status, title: title(html), hdr: page.headers.get("x-navi-web-version") });
    const asset = /src="([^"]+)"/.exec(html)?.[1];
    const a = await get(cookie, asset);
    const etag = a.headers.get("etag");
    report("页面引用的脚本由 Hub 发,不永久缓存、带内容 ETag", a.status === 200 && a.headers.get("cache-control") === "no-cache" && /^"[0-9a-f]{64}"$/.test(etag ?? ""), { asset, status: a.status, cache: a.headers.get("cache-control") });
    const again = await get(cookie, asset, { headers: { "if-none-match": etag } });
    report("内容没变时浏览器核对一次拿 304", again.status === 304, again.status);

    const body = randomBytes(20 * 1024 * 1024);
    const t = now();
    const e = await (await get(cookie, "/api/echo", { method: "POST", body, headers: { "content-type": "application/octet-stream" } })).json();
    report("20MB 上传穿过隧道且逐字节一致", e.bytes === body.length && e.sha256 === createHash("sha256").update(body).digest("hex"), { bytes: e.bytes, ms: now() - t });

    const s = await sseLatency(cookie, "/api/events?every=500", 10);
    const max = Math.max(...s.delays);
    report("SSE 长流逐条到达、没被缓冲", s.delays.length === 10 && max < 150, { events: s.delays.length, maxDelayMs: max, avgDelayMs: Math.round(s.delays.reduce((x, y) => x + y, 0) / s.delays.length) });

    const t2 = now();
    const rs = await Promise.all(Array.from({ length: 100 }, () => get(cookie, "/api/slow?ms=300").then((r) => r.status)));
    report("100 个并发慢请求在一条隧道上多路复用", rs.every((x) => x === 200) && now() - t2 < 2000, { ok: rs.filter((x) => x === 200).length, ms: now() - t2 });

    const sseCount = await (async () => {
      // 探针自己也以 alice 开着一条 SSE,所以看增量。
      const base = (await (await get(cookie, "/api/health")).json()).openSse;
      const stops = Array.from({ length: 8 }, () => sse(cookie, "/api/events?every=200", () => {}));
      await sleep(800);
      const open = (await (await get(cookie, "/api/health")).json()).openSse;
      stops.forEach((f) => f());
      await sleep(800);
      const after = (await (await get(cookie, "/api/health")).json()).openSse;
      return { base, open, after };
    })();
    report("浏览器断开 SSE,本机那头的订阅随之释放", sseCount.open - sseCount.base === 8 && sseCount.after === sseCount.base, sseCount);

    const ev = await get(cookie, "/api/evil.html");
    report("本机回的 HTML:只能下载 + sandbox + nosniff + 不带 Set-Cookie", ev.headers.get("content-disposition")?.startsWith("attachment") &&
      ev.headers.get("content-security-policy")?.startsWith("sandbox") && ev.headers.get("x-content-type-options") === "nosniff" && !ev.headers.get("set-cookie"),
      { cd: ev.headers.get("content-disposition"), csp: ev.headers.get("content-security-policy"), setCookie: ev.headers.get("set-cookie") });
    const svg = await get(cookie, "/api/evil.svg");
    report("本机回的 SVG:只能下载", svg.headers.get("content-disposition")?.startsWith("attachment"), svg.headers.get("content-disposition"));
    const sp = await get(cookie, "/api/sandboxed-page");
    report("本机自己已 sandbox 的页面(agent 产出的 HTML)原样内联", !sp.headers.get("content-disposition") && sp.headers.get("content-security-policy") === "sandbox allow-scripts", sp.headers.get("content-security-policy"));
    const hd = await (await get(cookie, "/api/headers", { headers: { authorization: "Bearer x", "x-navi-hub-user": "forged", "x-forwarded-for": "1.2.3.4" } })).json();
    report("浏览器的 cookie / authorization / 伪造头不会转给本机", !hd.headers.cookie && !hd.headers.authorization && !hd.headers["x-forwarded-for"] && hd.headers["x-navi-hub-user"] !== "forged", hd.headers);

    const bob = await login(bobKey);
    const bh = await (await get(bob, "/api/health")).json();
    report("另一个账号只到他自己的本机", bh.version === "0.3.12-dev.7f3a", bh.version);
  },

  async "dev-missing"([bobKey]) {
    const bob = await login(bobKey);
    const r = await get(bob, "/");
    const html = await r.text();
    report("开发版:Hub 没有产物时给明确提示页", r.status === 503 && html.includes("自己构建") && html.includes("--allow-unsigned"), { status: r.status, title: title(html) });
  },

  async "dev-present"([bobKey]) {
    const bob = await login(bobKey);
    const r = await get(bob, "/");
    report("开发版:管理员导入后按它发页面", r.status === 200 && title(await r.text()) === "Navi 0.3.12-dev.7f3a", r.status);
  },

  async fallback([carolKey]) {
    const base = "https://hub.test:8443";
    const cookie = await login(carolKey, base);
    const h = await (await get(cookie, "/api/health", {}, base)).json();
    report("中间层只放行 WebSocket 时自动退到 WebSocket", h.hubTunnel?.transport === "ws", h.hubTunnel);
    const body = randomBytes(5 * 1024 * 1024);
    const e = await (await get(cookie, "/api/echo", { method: "POST", body }, base)).json();
    report("WebSocket 通道上 5MB 上传一致", e.sha256 === createHash("sha256").update(body).digest("hex"), e.bytes);
    const s = await sseLatency(cookie, "/api/events?every=500", 6, base);
    report("WebSocket 通道上 SSE 逐条到达", s.delays.length === 6 && Math.max(...s.delays) < 150, { maxDelayMs: Math.max(...s.delays) });
  },

  // 本机升级到一个 Hub 还没有的官方版本:Hub 去发布地址拉,拉完按新版本发页面。
  async "upgrade-fetch"([aliceKey, version, oldAsset]) {
    const cookie = await login(aliceKey);
    const seen = [];
    const t0 = now();
    for (let i = 0; i < 40; i++) {
      const r = await get(cookie, "/");
      const tt = title(await r.text());
      if (seen.at(-1)?.title !== tt) seen.push({ status: r.status, title: tt, atMs: now() - t0 });
      if (r.status === 200) break;
      await sleep(250);
    }
    report(`本机升到 ${version} 后 Hub 自动下载并改发新版本页面`, seen.at(-1)?.title === `Navi ${version}`, seen);
    const old = await get(cookie, oldAsset);
    report("还开着的旧页面要的旧 chunk 仍然发得出", old.status === 200, { oldAsset, status: old.status });
  },

  async "fetch-fails"([aliceKey, version]) {
    const cookie = await login(aliceKey);
    const seen = [];
    for (let i = 0; i < 20; i++) {
      const r = await get(cookie, "/");
      const html = await r.text();
      if (seen.at(-1)?.title !== title(html)) seen.push({ status: r.status, title: title(html), failedMsg: html.includes("下载失败"), importCmd: html.includes("import-web") });
      if (html.includes("下载失败")) break;
      await sleep(250);
    }
    report(`发布地址没有 ${version} 时,提示页如实说下载失败并给出离线导入命令`, seen.at(-1)?.failedMsg && seen.at(-1)?.importCmd, seen);
  },

  // 自己构建、沿用官方版本号:Hub 已有官方那一份,内容对不上 —— 要给出导入提示,不能一直「正在准备」。
  async "custom-same-version"([key]) {
    const cookie = await login(key);
    const seen = [];
    for (let i = 0; i < 24; i++) {
      const r = await get(cookie, "/");
      const html = await r.text();
      if (seen.at(-1)?.title !== title(html)) seen.push({ status: r.status, title: title(html), importCmd: html.includes("--allow-unsigned") });
      if (html.includes("--allow-unsigned")) break;
      await sleep(250);
    }
    report("同版本号、内容不同:提示是自己构建的版本并给出导入命令", seen.at(-1)?.title === "你的 Navi 是自己构建的版本" && seen.at(-1)?.importCmd, seen);
  },

  // 管理员解绑后,已经连着的那条隧道也必须立刻不能用。
  async revoked([key]) {
    const cookie = await login(key);
    const t0 = now();
    let last;
    for (let i = 0; i < 40; i++) {
      const r = await get(cookie, "/api/health");
      last = { status: r.status, body: await r.json() };
      if (r.status === 503 && last.body.hubOffline) break;
      await sleep(250);
    }
    report("解绑后已连着的隧道当场失效(读不到本机)", last.status === 503 && last.body.hubOffline === true, { status: last.status, ms: now() - t0 });
    const w = await get(cookie, "/api/echo", { method: "POST", body: "after-unbind" });
    report("解绑后也写不进本机", w.status === 503, w.status);
    const st = await (await get(cookie, "/_hub/state")).json();
    report("Hub 状态显示不在线", st.online === false, st.online);
  },

  async "page-is"([key, expectTitle]) {
    const cookie = await login(key);
    const r = await get(cookie, "/");
    const tt = title(await r.text());
    report(`页面是「${expectTitle}」`, tt === expectTitle, { status: r.status, title: tt });
  },

  async tunnel([key, base = HUB]) {
    const cookie = await login(key, base);
    console.log(JSON.stringify((await (await get(cookie, "/api/health", {}, base)).json()).hubTunnel));
  },
};

await steps[step](args);
process.exit(failed ? 1 : 0);
