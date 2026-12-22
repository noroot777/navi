// Hub 的隧道与转发（docs/hub.md 第 3、4 节、第 8 节；hub-routes.md 第 2 节），原型 hub/proto/test/checks.mjs
// 那几组改成针对正式实现：真 Hub（navi serve）+ 假本机（hub-test-local.ts，用正式的拨号原语）。
//
//   · 转发：未登录 401；经隧道到本机；20MB 上传逐字节一致；SSE 逐条到达、浏览器断开后本机订阅释放；100 个并发
//     在一条隧道上多路复用；两个账号各到各的本机；
//   · 两道闸：浏览器的 cookie / authorization / 伪造的 x-navi-hub-* 和回合凭证不到本机；本机回的 HTML、SVG 只能
//     下载、带 sandbox 和 nosniff、Set-Cookie 被去掉；本机自己 sandbox 过的页面原样内联；x-navi-web-hash 原样过；
//   · 分流：经 Hub 不提供的接口回清楚的报错，不转；Hub 自己的接口路由没认领的也不转；
//   · 退路：非升级请求打隧道地址回 426；只放行 WebSocket 的中间层下自动退到 WebSocket，上传和 SSE 照常；
//   · 撤销：网页上解绑、命令行解绑（另一个进程）、停用账号、换绑到别的账号，已连着的隧道当场失效，再拨被拒；
//     本机发过 GOAWAY、不再接新请求、却还有 SSE 在传的会话，解绑时一样断；本机给的 CSP 只有真正的 sandbox 才算数；
//   · 离线：/api 回 503 + hubOffline + 上次在线；页面是 Hub 自己的「你的 Navi 不在线」；本机冻住（睡眠）后，
//     有人在用时 10 秒内标出离线；auth/state 的 hub 段。
//
// 跑法：npm -w server run test:hub-tunnel
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { bearer, bind, cleanup, freePort, http, navi, newMachine, sleep, sse, startHub, startLocal, type Hub } from "./hub-test-kit.js";
import { hubMachineId, withHubMachine } from "@navi/shared/hub";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

/**
 * 只放行 WebSocket 的中间层：普通请求照转（去掉 Upgrade），WebSocket 升级原样接通，别的升级（navi-tunnel/1）
 * 当普通请求转过去 —— Hub 那边看到的就是「升级头被吃掉了」。
 */
async function wsOnlyProxy(upstream: number): Promise<{ port: number; close: () => void }> {
  const port = await freePort();
  const strip = (req: IncomingMessage) => {
    const headers = { ...req.headers };
    delete headers.upgrade;
    delete headers.connection;
    return headers;
  };
  const relay = (req: IncomingMessage, res: ServerResponse) => {
    const up = httpRequest({ host: "127.0.0.1", port: upstream, method: req.method, path: req.url, headers: strip(req) }, (r) => {
      res.writeHead(r.statusCode!, r.headers);
      r.pipe(res);
    });
    up.on("error", () => res.destroy());
    req.pipe(up);
  };
  const proxy = createServer(relay);
  proxy.on("upgrade", (req, socket, head) => {
    const websocket = String(req.headers.upgrade).toLowerCase() === "websocket";
    const headers = websocket ? req.headers : { ...strip(req), connection: "close" };
    const up = connect(upstream, "127.0.0.1", () => {
      up.write(`${req.method} ${req.url} HTTP/1.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`);
      if (head.length) up.write(head);
      socket.pipe(up).pipe(socket);
    });
    up.on("error", () => socket.destroy());
    socket.on("error", () => up.destroy());
  });
  await new Promise<void>((resolve) => proxy.listen(port, "127.0.0.1", resolve));
  return { port, close: () => proxy.close() };
}

async function until<T>(label: string, timeoutMs: number, probe: () => Promise<T | null | undefined | false>): Promise<T> {
  const started = Date.now();
  for (;;) {
    const hit = await probe().catch(() => null);
    if (hit) return hit;
    assert.ok(Date.now() - started < timeoutMs, `${timeoutMs}ms 内没等到：${label}`);
    await sleep(100);
  }
}

let hub: Hub | null = null;
try {
  hub = await startHub("tunnel");
  const { port } = hub;
  const admin = bearer(hub.adminKey);
  const member = bearer(hub.memberKey);

  // ── 没绑本机：/api 503 说清去哪绑；未登录 401 ────────────────────────────────────
  assert.equal((await http(port, "GET", "/api/projects")).status, 401, "未登录访问 /api 被挡");
  const unbound = await http(port, "GET", "/api/projects", { headers: admin });
  assert.equal(unbound.status, 503);
  assert.equal(unbound.json().hubOffline, true);
  assert.equal(unbound.json().bound, false);
  assert.match(unbound.json().error, /绑定本机/);
  assert.equal((await http(port, "GET", "/api/health")).json().ok, true, "没登录的人问的是 Hub 自己的 health");

  // ── 接上两台本机 ────────────────────────────────────────────────────────────
  const machineA = newMachine("machine-a");
  const machineB = newMachine("machine-b");
  const fingerprintA = await bind(hub, hub.adminKey, machineA);
  const fingerprintB = await bind(hub, hub.memberKey, machineB);
  const localA = startLocal({ hubUrl: hub.url, machine: machineA, name: "a", version: "0.4.0", webHash: HASH_A, transport: "upgrade" });
  const localB = startLocal({ hubUrl: hub.url, machine: machineB, name: "b", version: "0.4.1", webHash: HASH_B, transport: "upgrade" });
  const connectedA = await localA.waitFor((e) => e.ev === "connected", 20_000, "本机 A 连上");
  assert.equal(connectedA.transport, "upgrade");
  assert.deepEqual(connectedA.account, { userId: connectedA.account.userId, name: "张三", admin: true, admins: ["张三"] }, "握手应答里带着账号、是不是管理员、管理员是谁");
  const connectedB = await localB.waitFor((e) => e.ev === "connected", 20_000, "本机 B 连上");
  assert.equal(connectedB.account.admin, false);
  assert.deepEqual(connectedB.account.admins, ["张三"]);

  {
    const health = (await http(port, "GET", "/api/health", { headers: admin })).json();
    assert.equal(health.local, "a", "登录了的人问 /api/health 转给他自己的本机");
    assert.equal(health.transport, "upgrade");
    assert.equal((await http(port, "GET", "/api/health", { headers: member })).json().local, "b", "另一个账号只到他自己的本机");
    const hubHealth = (await http(port, "GET", "/api/hub/health")).json();
    assert.equal(hubHealth.tunnels, 2, "Hub 的健康检查报隧道数");

    const state = (await http(port, "GET", "/api/auth/state", { headers: admin })).json();
    assert.equal(state.hub.bound, true);
    assert.equal(state.hub.online, true);
    assert.equal(state.hub.version, "0.4.0");
    assert.equal(state.hub.transport, "upgrade");
    assert.equal(state.hub.webOnHub, false, "Hub 上还没有这一份前端");
    const status = await localA.waitFor((e) => e.ev === "status", 10_000, "Hub 告诉本机「Hub 上有没有你这份前端」");
    assert.equal(status.body.webOnHub, false);
    assert.equal(status.body.webHash, HASH_A);
    assert.equal(status.body.account.name, "张三");
  }

  // ── 转发：上传、SSE、并发 ─────────────────────────────────────────────────────
  {
    const body = randomBytes(20 * 1024 * 1024);
    const echoed = (await http(port, "POST", "/api/echo", { headers: { ...admin, "content-type": "application/octet-stream" }, body })).json();
    assert.equal(echoed.bytes, body.length, "20MB 上传穿过隧道");
    assert.equal(echoed.sha256, createHash("sha256").update(body).digest("hex"), "逐字节一致");

    const delays: number[] = [];
    await new Promise<void>((resolve) => {
      const stop = sse(port, "/api/events?every=300", admin, (data) => {
        delays.push(Date.now() - data.ts);
        if (delays.length >= 6) { stop(); resolve(); }
      });
    });
    assert.ok(Math.max(...delays) < 300, `SSE 逐条到达、没被攒着：${delays}`);

    const started = Date.now();
    const statuses = await Promise.all(Array.from({ length: 100 }, () => http(port, "GET", "/api/slow?ms=300", { headers: admin }).then((r) => r.status)));
    assert.ok(statuses.every((s) => s === 200), `100 个并发全部成功：${statuses.filter((s) => s !== 200)}`);
    assert.ok(Date.now() - started < 3_000, `一条隧道上多路复用（${Date.now() - started}ms）`);

    const base = (await http(port, "GET", "/api/health", { headers: admin })).json().openSse;
    const stops = Array.from({ length: 8 }, () => sse(port, "/api/events?every=200", admin, () => {}));
    await until("8 条 SSE 都到了本机", 5_000, async () => (await http(port, "GET", "/api/health", { headers: admin })).json().openSse === base + 8);
    stops.forEach((stop) => stop());
    await until("浏览器断开后本机那头的订阅全部释放", 5_000, async () => (await http(port, "GET", "/api/health", { headers: admin })).json().openSse === base);
  }

  // ── 两道闸 ─────────────────────────────────────────────────────────────────
  {
    const sent = (await http(port, "GET", "/api/headers", {
      headers: {
        ...admin, cookie: "navi_session=x", "x-forwarded-for": "1.2.3.4", "x-navi-hub-user": "forged", "x-ash-hub-user": "forged",
        "x-navi-turn-token": "t", "x-navi-source-task-id": "s", "x-navi-host-token": "h", "x-navi-human-action-token": "keep",
      },
    })).json().headers;
    for (const name of ["cookie", "authorization", "x-forwarded-for", "x-ash-hub-user", "x-navi-turn-token", "x-navi-source-task-id", "x-navi-host-token"]) {
      assert.equal(sent[name], undefined, `${name} 不转给本机`);
    }
    assert.equal(sent["x-navi-hub-user"], connectedA.account.userId, "本机看到的 x-navi-hub-user 是 Hub 自己填的");
    assert.equal(decodeURIComponent(sent["x-navi-hub-name"]), "张三");
    assert.equal(sent["x-navi-human-action-token"], "keep", "真人动作凭据照转（本机拿它核对）");

    const evil = await http(port, "GET", "/api/evil.html", { headers: admin });
    assert.match(String(evil.headers["content-disposition"]), /^attachment/, "本机回的 HTML 只能下载");
    assert.match(String(evil.headers["content-security-policy"]), /^sandbox/);
    assert.equal(evil.headers["x-content-type-options"], "nosniff");
    assert.equal(evil.headers["set-cookie"], undefined, "本机种不了 Hub 域名上的 cookie");
    assert.match(String((await http(port, "GET", "/api/evil.svg", { headers: admin })).headers["content-disposition"]), /^attachment/, "SVG 只能下载");
    const page = await http(port, "GET", "/api/sandboxed-page", { headers: admin });
    assert.equal(page.headers["content-disposition"], undefined, "本机自己 sandbox 过的页面原样内联");
    assert.equal(page.headers["content-security-policy"], "sandbox allow-scripts");
    // 「像有 sandbox」不算：浏览器不认的指令名、当成别的指令的参数、带 allow-same-origin（任何一份策略里）都套 Hub 自己的。
    const withCsp = (csp: string) => http(port, "GET", `/api/csp-page?csp=${encodeURIComponent(csp)}`, { headers: admin });
    for (const csp of [
      "sandbox-foo; default-src 'self' 'unsafe-inline'", "sandbox.x allow-scripts", "script-src 'none' sandbox", "",
      "sandbox allow-scripts allow-same-origin", "sandbox allow-scripts, default-src *; sandbox ALLOW-SAME-ORIGIN",
    ]) {
      const reply = await withCsp(csp);
      assert.match(String(reply.headers["content-security-policy"]), /^sandbox; default-src 'none'/, `CSP「${csp}」关不进不透明源：套 Hub 自己的`);
      assert.match(String(reply.headers["content-disposition"]), /^attachment/, `CSP「${csp}」：HTML 只能下载`);
    }
    for (const csp of ["SANDBOX allow-scripts", "default-src 'none'; sandbox allow-scripts allow-forms", "default-src *, sandbox allow-scripts"]) {
      const reply = await withCsp(csp);
      assert.equal(reply.headers["content-security-policy"], csp, `CSP「${csp}」确实关进了不透明源：原样放行`);
      assert.equal(reply.headers["content-disposition"], undefined);
    }
    const png = await http(port, "GET", "/api/photo.png", { headers: admin });
    assert.equal(png.headers["content-disposition"], undefined, "位图内联");
    assert.match(String(png.headers["content-security-policy"]), /^sandbox/);
    const json = await http(port, "GET", "/api/health", { headers: admin });
    assert.equal(json.headers["x-navi-web-hash"], HASH_A, "本机的 x-navi-web-hash 原样过");
    assert.equal((await http(port, "GET", "/api/auth/state", { headers: admin })).headers["x-navi-web-hash"], undefined, "Hub 自己的接口不发这个头");
  }

  // ── 分流 ───────────────────────────────────────────────────────────────────
  for (const path of ["/api/open-local", "/api/handoff/ping", "/api/host", "/api/tasks/t1/file/open", "/api/llm-providers/p/convert/v1/chat", "/api/projects/p/members", "/api/tasks/t1/preview/open/s1"]) {
    const refused = await http(port, "GET", path, { headers: admin });
    assert.equal(refused.status, 403, `${path} 经 Hub 不提供：${refused.text}`);
    assert.equal(refused.json().notViaHub, true);
  }
  assert.equal((await http(port, "GET", "/api/hub/nope", { headers: admin })).status, 404, "Hub 自己的前缀下没认领的不转");
  assert.equal((await http(port, "GET", "/api/auth/nope", { headers: admin })).status, 404);
  for (const path of ["/preview/t/x/s/", "/mobile", "/review/a.mp4"]) {
    assert.equal((await http(port, "GET", path, { headers: admin })).status, 404, `${path} 经 Hub 不提供`);
  }
  assert.equal((await http(port, "GET", "/_hub/tunnel")).status, 426, "隧道地址收到非升级请求回 426");

  // ── 只放行 WebSocket 的中间层：自动退到 WebSocket ─────────────────────────────
  {
    const proxy = await wsOnlyProxy(port);
    const machineC = newMachine("machine-c");
    const created = await http(port, "POST", "/api/users", { headers: admin, body: { name: "王五" } });
    const carolKey = (await http(port, "POST", `/api/auth/claim/${created.json().inviteUrl.split("/").at(-1)}`)).json().key;
    await bind(hub, carolKey, machineC);
    const localC = startLocal({
      hubUrl: `http://127.0.0.1:${proxy.port}`, signHost: new URL(hub.url).host, machine: machineC, name: "c", version: "0.4.0", webHash: HASH_A, transport: "auto",
    });
    const first = await localC.waitFor((e) => e.ev === "dial-failed", 20_000, "本机 C 第一次拨号");
    assert.match(first.error, /^HTTP 426/, `Upgrade 被中间层吃掉：先收到 426（${first.error}）`);
    assert.equal(first.fallback, true);
    const viaWs = await localC.waitFor((e) => e.ev === "connected", 10_000, "退到 WebSocket 连上");
    assert.equal(viaWs.transport, "ws");
    assert.ok(viaWs.t - first.t < 2_000, `收到 426 之后马上退到 WebSocket（${viaWs.t - first.t}ms）`);
    const carol = bearer(carolKey);
    assert.equal((await http(port, "GET", "/api/health", { headers: carol })).json().transport, "ws");
    const body = randomBytes(5 * 1024 * 1024);
    assert.equal((await http(port, "POST", "/api/echo", { headers: carol, body })).json().sha256, createHash("sha256").update(body).digest("hex"), "WebSocket 通道上 5MB 上传一致");
    const ticks: number[] = [];
    await new Promise<void>((resolve) => {
      const stop = sse(port, "/api/events?every=200", carol, (data) => { ticks.push(Date.now() - data.ts); if (ticks.length >= 4) { stop(); resolve(); } });
    });
    assert.ok(Math.max(...ticks) < 300, "WebSocket 通道上 SSE 逐条到达");
    await localC.stop();
    proxy.close();
  }

  // ── 撤销：网页上解绑 → 当场失效、再拨被拒；本机发过 GOAWAY、还有 SSE 在传的会话也一样 ──────────
  {
    const ticks: number[] = [];
    const stopSse = sse(port, "/api/events?every=200", admin, (data) => ticks.push(data.n));
    await until("SSE 开始到达", 5_000, async () => ticks.length >= 2);
    assert.equal((await http(port, "POST", "/api/goaway", { headers: admin })).status, 200);
    await until("GOAWAY 之后 Hub 不再往这条会话上派新请求", 5_000, async () => (await http(port, "GET", "/api/health", { headers: admin })).status === 503);
    const draining = ticks.length;
    await until("存量的 SSE 照样在传", 5_000, async () => ticks.length >= draining + 3);
    const unbindAt = Date.now();
    assert.equal((await http(port, "DELETE", `/api/hub/bindings/${fingerprintA}`, { headers: admin })).status, 200);
    const gone = await http(port, "GET", "/api/health", { headers: admin });
    assert.equal(gone.status, 503, `网页上解绑后当场读不到本机（${Date.now() - unbindAt}ms）`);
    assert.equal(gone.json().bound, false);
    assert.equal((await http(port, "POST", "/api/echo", { headers: admin, body: "x" })).status, 503, "也写不进去");
    const atUnbind = ticks.length;
    await sleep(1_500);
    assert.ok(ticks.length <= atUnbind + 1, `解绑后 GOAWAY 过的会话上的 SSE 也停了（解绑后又到了 ${ticks.length - atUnbind} 条）`);
    stopSse();
    await localA.waitFor((e) => e.ev === "dial-failed" && e.refused && e.t > unbindAt, 10_000, "解绑后再拨被拒（401）");
    // 重新绑上：本机自己连回来。
    await bind(hub, hub.adminKey, machineA);
    await localA.waitFor((e) => e.ev === "connected" && e.t > unbindAt, 10_000, "重新绑定后连回来");
    await until("重新绑定后读得到本机", 5_000, async () => (await http(port, "GET", "/api/health", { headers: admin })).json().local === "a");
  }

  // ── 撤销：命令行解绑（另一个进程，通知不到服务）→ 2 秒复核内断开 ──────────────────
  {
    const before = Date.now();
    const out = navi(hub.data, ["hub", "unbind", "张三"]);
    assert.equal(out.status, 0, out.out);
    await until("命令行解绑后隧道断开", 4_000, async () => (await http(port, "GET", "/api/health", { headers: admin })).status === 503);
    assert.ok(Date.now() - before < 4_000 + 2_000, "没人访问也及时断开（每 2 秒整体复核）");
    await bind(hub, hub.adminKey, machineA);
    await until("再绑回来", 10_000, async () => (await http(port, "GET", "/api/health", { headers: admin })).json().local === "a");
  }

  // ── 撤销：停用账号 → 当场失效，恢复后连回来 ────────────────────────────────────
  {
    const users = (await http(port, "GET", "/api/users", { headers: admin })).json();
    const li = (users.users ?? users).find((u: { name: string }) => u.name === "李四");
    const suspendAt = Date.now();
    const suspended = await http(port, "POST", `/api/users/${li.id}/suspend`, { headers: admin });
    assert.equal(suspended.status, 200, suspended.text);
    await localB.waitFor((e) => e.ev === "disconnected" && e.t > suspendAt, 5_000, "停用后隧道当场断开");
    await localB.waitFor((e) => e.ev === "dial-failed" && e.refused && e.t > suspendAt, 5_000, "停用后再拨被拒");
    assert.equal((await http(port, "POST", `/api/users/${li.id}/resume`, { headers: admin })).status, 200);
    await localB.waitFor((e) => e.ev === "connected" && e.t > suspendAt, 10_000, "恢复后连回来");
  }

  // ── 撤销：同一台机器换绑到别的账号 → 原账号那条当场失效 ─────────────────────────
  {
    const before = Date.now();
    await bind(hub, hub.memberKey, machineA);
    const lost = await http(port, "GET", "/api/health", { headers: admin });
    assert.equal(lost.status, 503, "机器 A 换绑给李四：张三这边当场读不到");
    await localA.waitFor((e) => e.ev === "connected" && e.t > before && e.account.name === "李四", 10_000, "机器 A 以李四的身份连回来");
    // 李四名下现在有两台：各按编号到，原来那台（B）没被顶掉（6.7；多台的其余几条在 test:hub-machines）。
    const at = (fingerprint: string) => http(port, "GET", withHubMachine("/api/health", hubMachineId(fingerprint)), { headers: member });
    await until("李四按编号到得了机器 A", 5_000, async () => (await at(fingerprintA)).json().local === "a");
    assert.equal((await at(fingerprintB)).json().local, "b", "李四原来那台（B）照常");
    assert.ok(!localB.events.some((e) => e.ev === "disconnected" && e.t > before), "B 的隧道没断过");
    await localB.stop();
    await bind(hub, hub.adminKey, machineA);
    await until("机器 A 回到张三名下", 10_000, async () => (await http(port, "GET", "/api/health", { headers: admin })).json().local === "a");
  }

  // ── 离线：本机冻住（睡眠）→ 有人在用时 10 秒内标出离线；离线页 ───────────────────
  {
    await sleep(5_500); // 让隧道「有一阵没回过话」，下一次取用才会去探
    localA.pause();
    const frozeAt = Date.now();
    await until("本机冻住后 Hub 标出离线", 10_000, async () => {
      const reply = await http(port, "GET", "/api/health", { headers: admin, timeoutMs: 5_000 }).catch(() => null);
      return reply?.status === 503 && reply.json().hubOffline;
    });
    assert.ok(Date.now() - frozeAt < 10_000, `有人在用时 10 秒内标出离线（${Date.now() - frozeAt}ms）`);
    const offline = (await http(port, "GET", "/api/projects", { headers: admin })).json();
    assert.equal(offline.bound, true);
    assert.ok(offline.lastSeen?.at, "带着上次在线");
    assert.equal(offline.lastSeen.version, "0.4.0");
    const page = await http(port, "GET", "/", { headers: admin });
    assert.equal(page.status, 503);
    assert.match(page.text, /你的 Navi 不在线/);
    assert.match(page.text, /上次在线是 <time datetime="/);
    assert.match(page.text, /http-equiv="refresh" content="10"/, "每 10 秒自动刷新");
    assert.match(String(page.headers["content-security-policy"]), /script-src 'sha256-/, "提示页的 CSP 只放它自己那段脚本");
    const state = (await http(port, "GET", "/api/auth/state", { headers: admin })).json();
    assert.equal(state.hub.online, false);
    assert.ok(state.hub.lastSeen);
    localA.resume();
    await until("醒来后自己连回来", 15_000, async () => (await http(port, "GET", "/api/health", { headers: admin })).json().local === "a");
    await localA.stop();
  }

  console.log("✓ hub-tunnel：转发、上传、SSE、并发、两道闸、分流、426 与 WebSocket 通道、解绑/命令行解绑/停用/换绑当场失效、离线判定与离线页");
} finally {
  await hub?.stop();
  cleanup();
}
