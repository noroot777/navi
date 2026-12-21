// test:hub-local-gate —— 本机这一侧的身份闸和连接器，用一台假 Hub 直接在隧道上发请求（docs/hub.md 4.1、6.2）。
// 真 Hub 会替浏览器去掉凭证头、改写 Host、不转 `/api/hub/*`；这里绕过它，钉住的是**本机自己那一道**：
//
//   · 隧道上来的请求一律不算本机直连：`:authority` 写成 localhost、带 X-Forwarded-For 127.0.0.1 也一样。
//   · 带了别的凭证（cookie、Bearer、真人动作凭据、setup token）的拒；本机设置 → Hub 那几条拒；`/api` 之外只放 `GET /`。
//   · Hub 专用的两条（identity、status）只认隧道，本机直连 404；状态通知只采用更大的号，回已采用的号；指纹对不上
//     本机此刻这份前端时 health 答「不知道」。
//   · 关掉「允许经 Hub 访问」：在途的 SSE 当场断，Hub 收到连接关闭；打开后自己再拨上来。
//   · 收紧某一项开关：已经放进来的长流当场断、换一条新会话，新会话上照新开关核对；放宽不断。
//   · 本机解绑：用机器私钥签了 `/_hub/unbind`，会话当场断。
//   · 绑定在途（Hub 的绑定应答压着不回）：另一处再绑当场 409；这时断开并解绑，迟到的绑定作废、Hub 上刚换到的那条
//     被解掉；这时关掉经 Hub 访问，迟到的绑定不把它重新打开。
//   · 设置 → Hub 的接口收到不是对象的 JSON（null、数组）答 400。
//   · Hub 回 401：本机落「被拒」写着 Hub 给的原因；Hub 回 426：本机退到 WebSocket 再拨，之后一直用它。
//   · 绑着 Hub、正在绑 Hub 都不让转多人；解绑后转了多人，绑定不收，看状态照样能看（不锁死）。
//
// 本机不带 NAVI_LOCAL_ONLY（要测转多人；NAVI_LOCAL_ONLY 下照样能连由 test:hub-local 钉住）。
import assert from "node:assert/strict";
import http from "node:http";
import http2, { type ClientHttp2Session } from "node:http2";
import type { Duplex } from "node:stream";
import { HUB_TUNNEL_HEADERS, HUB_TUNNEL_PATH, HUB_TUNNEL_PROTOCOL, HUB_TUNNEL_WS_PATH, hubUnbindCanonical, type HubTunnelAccount } from "@navi/shared/hub";
import { fingerprintOf, verifyWithPeerKey } from "../src/handoff-identity.js";
import { acceptKeyFor, wsDuplex } from "../src/hub/ws-frames.js";
import { cleanup, freePort, http as call, scratch, sleep } from "./hub-test-kit.js";
import { bindLocal, startLocalNavi, writeWebRoot } from "./hub-local-kit.js";

let failures = 0;
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures++;
    console.error(`  ✗ ${name}\n    ${(error as Error).stack?.split("\n").slice(0, 6).join("\n    ")}`);
  }
}

// ── 假 Hub ────────────────────────────────────────────────────────────────────
const account: HubTunnelAccount = { userId: "u-wang", name: "王五", admin: true, admins: ["王五"] };
const port = await freePort();
const hubUrl = `http://127.0.0.1:${port}`;
const fake = {
  /** 下一次拨号怎么答：放行、401、Upgrade 不放行（426，逼本机退到 WebSocket）。 */
  tunnel: "ok" as "ok" | "refuse" | "426",
  dials: [] as Array<{ path: string; status: number }>,
  session: null as ClientHttp2Session | null,
  sessions: 0,
  unbinds: [] as Array<{ fingerprint: string; verified: boolean }>,
  /** 为真时下一次 `/_hub/bind` 的应答压着不回，`release` 放行。 */
  holdBind: false,
  release: null as (() => void) | null,
};
const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
};
const readBody = (req: http.IncomingMessage) => new Promise<any>((resolve) => {
  const chunks: Buffer[] = [];
  req.on("data", (d: Buffer) => chunks.push(d));
  req.on("end", () => resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")));
});
const server = http.createServer(async (req, res) => {
  if (req.method === "POST" && req.url === "/_hub/bind/preview") return json(res, 200, { publicUrl: hubUrl, account: { name: account.name }, admins: account.admins });
  if (req.method === "POST" && req.url === "/_hub/bind") {
    const body = await readBody(req);
    const reply = () => json(res, 200, { user: { id: account.userId, name: account.name }, fingerprint: fingerprintOf(body.publicKey) });
    if (!fake.holdBind) return reply();
    fake.holdBind = false;
    fake.release = () => { fake.release = null; reply(); };
    return;
  }
  if (req.method === "POST" && req.url === "/_hub/unbind") {
    const body = await readBody(req);
    const fingerprint = fingerprintOf(body.publicKey);
    const canonical = hubUnbindCanonical({ hubHost: new URL(hubUrl).host, ts: body.ts, nonce: body.nonce, fingerprint });
    fake.unbinds.push({ fingerprint, verified: verifyWithPeerKey(body.publicKey, canonical, body.signature) });
    fake.session?.destroy();
    return json(res, 200, { ok: true });
  }
  json(res, 404, { error: "没有这个接口" });
});
server.on("upgrade", (req, socket: import("node:net").Socket, head: Buffer) => {
  const path = req.url ?? "";
  const ws = path === HUB_TUNNEL_WS_PATH;
  const refuse = (status: number, text: string) => {
    fake.dials.push({ path, status });
    socket.end(`HTTP/1.1 ${status} X\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(text)}\r\nconnection: close\r\n\r\n${text}`);
  };
  if (!ws && path !== HUB_TUNNEL_PATH) return refuse(404, "no");
  if (fake.tunnel === "refuse") return refuse(401, "这台机器没有绑定到任何启用中的账号（假 Hub）");
  if (fake.tunnel === "426" && !ws) return refuse(426, "Upgrade Required");
  fake.dials.push({ path, status: 101 });
  const accountHeader = `${HUB_TUNNEL_HEADERS.account}: ${Buffer.from(JSON.stringify(account)).toString("base64url")}\r\n`;
  let stream: Duplex;
  if (ws) {
    socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n" +
      `sec-websocket-accept: ${acceptKeyFor(String(req.headers["sec-websocket-key"]))}\r\n${accountHeader}\r\n`);
    stream = wsDuplex(socket, { mask: false, head });
  } else {
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: ${HUB_TUNNEL_PROTOCOL}\r\nconnection: Upgrade\r\n${accountHeader}\r\n`);
    if (head?.length) socket.unshift(head);
    socket.on("end", () => socket.destroy());
    stream = socket;
  }
  const session = http2.connect("http://navi-local.invalid", { createConnection: () => stream });
  session.on("error", () => {});
  fake.session = session;
  fake.sessions++;
});
await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));

type TunnelReply = { status: number; headers: http2.IncomingHttpHeaders; text: string; json: () => any };
function viaTunnel(method: string, path: string, headers: Record<string, string> = {}, body?: unknown): Promise<TunnelReply> {
  const session = fake.session;
  assert.ok(session && !session.destroyed, "假 Hub 手上没有活着的隧道");
  return new Promise((resolve, reject) => {
    const stream = session.request({
      ":method": method, ":path": path, ":authority": "localhost",
      ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers,
    });
    let responseHeaders: http2.IncomingHttpHeaders = {};
    const chunks: Buffer[] = [];
    stream.on("response", (h) => { responseHeaders = h; });
    stream.on("data", (d: Buffer) => chunks.push(d));
    stream.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      resolve({ status: Number(responseHeaders[":status"]), headers: responseHeaders, text, json: () => JSON.parse(text) });
    });
    stream.on("error", reject);
    stream.setTimeout(10_000, () => stream.close());
    stream.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function waitFor(what: string, predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const began = Date.now();
  while (!predicate()) {
    assert.ok(Date.now() - began < timeoutMs, `${timeoutMs}ms 内没等到${what}`);
    await sleep(50);
  }
}
const liveSession = () => !!fake.session && !fake.session.destroyed;

// ── 本机 ──────────────────────────────────────────────────────────────────────
const webRoot = `${scratch}/gate-web`;
const build = writeWebRoot(webRoot, "dev+ccc3333", "gate-build");
const local = await startLocalNavi("gate", webRoot, { localOnly: false });

/** 发一次绑定，Hub 的绑定应答压着；回在途的那个请求（包一层：async 函数直接回 Promise 会被 await 摊平）。 */
async function bindHeld(code: string): Promise<{ pending: Promise<import("./hub-test-kit.js").Reply> }> {
  fake.holdBind = true;
  const preview = await local.call("POST", "/api/hub/connection/preview", { hubUrl, code });
  assert.equal(preview.status, 200, preview.text);
  const pending = local.call("POST", "/api/hub/connection", { hubUrl, code, acknowledged: true });
  await waitFor("绑定应答被压住", () => fake.release !== null, 5_000);
  return { pending };
}
const convertToMulti = () => local.call("POST", "/api/auth/setup", { mode: "multi", adminName: "Owner", dirName: "owner", rootDir: `${scratch}/gate-users` });

try {
  await check("绑上假 Hub，隧道拨上来（Upgrade）", async () => {
    await bindLocal(local, hubUrl, "CODE-1234");
    await local.waitHub((h) => h?.state === "connected", "隧道连上");
    await waitFor("假 Hub 拿到会话", liveSession);
    assert.deepEqual(fake.dials.at(-1), { path: HUB_TUNNEL_PATH, status: 101 });
  });

  await check("隧道上来的请求不算本机直连：authority 写 localhost、X-Forwarded-For 写 127.0.0.1 也一样", async () => {
    const health = await viaTunnel("GET", "/api/health", { "x-forwarded-for": "127.0.0.1", "x-real-ip": "127.0.0.1" });
    assert.equal(health.status, 200, health.text);
    assert.equal(health.json().instance, undefined, health.text);
    assert.ok((await local.call("GET", "/api/health")).json().instance, "本机直连能读到 instance");
  });

  await check("带了别的凭证的请求一律拒，标 hubDenied", async () => {
    for (const headers of [{ cookie: "navi_session=x" }, { authorization: "Bearer navi_x" }, { "x-navi-turn-token": "t" }, { "x-navi-setup-token": "s" }]) {
      const reply = await viaTunnel("GET", "/api/projects", headers);
      assert.equal(reply.status, 403, `${JSON.stringify(headers)} → ${reply.status} ${reply.text}`);
      assert.equal(reply.json().hubDenied, true);
    }
    assert.equal((await viaTunnel("GET", "/api/projects")).status, 200, "不带的照常放");
  });

  await check("本机设置 → Hub 那几条经隧道一律拒（改不了开关、解不了绑、导不出前端）", async () => {
    for (const [method, path, body] of [["GET", "/api/hub/connection"], ["PATCH", "/api/hub/connection", { permissions: { terminal: true } }],
      ["DELETE", "/api/hub/connection"], ["GET", "/api/hub/export-web"], ["GET", "/api/hub/audit"]] as const) {
      const reply = await viaTunnel(method, path, {}, body);
      assert.equal(reply.status, 403, `${method} ${path} → ${reply.status} ${reply.text}`);
    }
    assert.equal((await local.call("GET", "/api/hub/connection")).json().permissions.terminal, false, "开关没被改");
  });

  await check("终端默认关；/api 之外只放 GET /，别的本机页面不转；没有的 /api 路径照常 404", async () => {
    const terminal = await viaTunnel("POST", "/api/projects/p/terminal/sessions", {}, {});
    assert.equal(terminal.status, 403, terminal.text);
    const index = await viaTunnel("GET", "/");
    assert.equal(index.status, 200, index.text);
    assert.match(index.text, /gate-build/);
    for (const path of ["/mobile", "/assets/x.js", "/review/x.mp4"]) assert.equal((await viaTunnel("GET", path)).status, 403, path);
    assert.equal((await viaTunnel("GET", "/api/no-such-thing")).status, 404);
  });

  await check("Hub 专用的两条只认隧道：本机直连 404", async () => {
    const identity = await viaTunnel("GET", "/api/hub/identity");
    assert.equal(identity.status, 200, identity.text);
    assert.deepEqual(identity.json(), { version: "dev+ccc3333", webHash: build.webHash });
    assert.equal((await local.call("GET", "/api/hub/identity")).status, 404);
    assert.equal((await local.call("POST", "/api/hub/status", { seq: 9, webOnHub: true, version: "x", webHash: build.webHash, account })).status, 404);
  });

  await check("状态通知只采用更大的号，回已采用的号；指纹对不上此刻这份前端时 health 答「不知道」", async () => {
    const status = (seq: number, webOnHub: boolean, webHash = build.webHash) =>
      viaTunnel("POST", "/api/hub/status", {}, { seq, webOnHub, version: "dev+ccc3333", webHash, account });
    assert.equal((await status(2, true)).json().appliedSeq, 2);
    assert.equal((await local.hubHealth()).webOnHub, true);
    assert.equal((await status(1, false)).json().appliedSeq, 2, "迟到的旧号不采用");
    assert.equal((await local.hubHealth()).webOnHub, true);
    assert.equal((await status(3, false)).json().appliedSeq, 3);
    assert.equal((await local.hubHealth()).webOnHub, false);
    assert.equal((await status(4, true, "f".repeat(64))).json().appliedSeq, 4);
    assert.equal((await local.hubHealth()).webOnHub, null, "说的是另一份前端，本机此刻这份不知道");
  });

  await check("关掉「允许经 Hub 访问」：在途的 SSE 当场断、会话关掉；打开后自己再拨上来", async () => {
    const session = fake.session!;
    const sessionsBefore = fake.sessions;
    const stream = session.request({ ":method": "GET", ":path": "/api/events", ":authority": "localhost" });
    let opened = false;
    let ended = false;
    stream.on("response", (h) => { opened = h[":status"] === 200; });
    stream.on("data", () => {});
    stream.on("close", () => { ended = true; });
    stream.on("error", () => { ended = true; });
    stream.end();
    await waitFor("SSE 开起来", () => opened, 5_000);
    const off = await local.call("PATCH", "/api/hub/connection", { enabled: false });
    assert.equal(off.status, 200, off.text);
    await waitFor("在途 SSE 断开", () => ended, 3_000);
    await waitFor("会话关掉", () => session.destroyed || session.closed, 3_000);
    await sleep(1_500);
    assert.equal(fake.sessions, sessionsBefore, "关着时不再拨");
    await local.call("PATCH", "/api/hub/connection", { enabled: true });
    await waitFor("重新拨上来", () => fake.sessions > sessionsBefore && liveSession());
    assert.equal((await viaTunnel("GET", "/api/projects")).status, 200);
  });

  await check("收紧某一项开关：已经放进来的长流当场断、换一条新会话，新会话照新开关核对；放宽不断", async () => {
    const openStream = () => {
      const stream = fake.session!.request({ ":method": "GET", ":path": "/api/events", ":authority": "localhost" });
      const state = { opened: false, ended: false };
      stream.on("response", (h) => { state.opened = h[":status"] === 200; });
      stream.on("data", () => {});
      stream.on("close", () => { state.ended = true; });
      stream.on("error", () => { state.ended = true; });
      stream.end();
      return state;
    };
    const first = fake.session!;
    const loosenStream = openStream();
    await waitFor("事件流开起来", () => loosenStream.opened, 5_000);
    assert.equal((await local.call("PATCH", "/api/hub/connection", { permissions: { terminal: true } })).status, 200);
    await sleep(500);
    assert.ok(!loosenStream.ended && !first.destroyed, "放宽不换会话");

    for (const key of ["terminal", "fsBrowse"] as const) {
      const before = fake.session!;
      const sessionsBefore = fake.sessions;
      const stream = before === first ? loosenStream : openStream();
      await waitFor("事件流开起来", () => stream.opened, 5_000);
      const tightened = await local.call("PATCH", "/api/hub/connection", { permissions: { [key]: false } });
      assert.equal(tightened.status, 200, tightened.text);
      await waitFor(`关掉 ${key} 后在途的长流断开`, () => stream.ended, 3_000);
      await waitFor("换了一条新会话", () => fake.sessions > sessionsBefore && liveSession());
      assert.ok(before.destroyed || before.closed, "旧会话收掉了");
    }
    assert.equal((await viaTunnel("GET", "/api/fs/browse/root")).status, 403, "新会话照新开关核对");
    assert.equal((await viaTunnel("GET", "/api/terminal-commands")).status, 403);
    assert.equal((await local.call("PATCH", "/api/hub/connection", { permissions: { fsBrowse: true } })).status, 200);
    assert.equal((await viaTunnel("GET", "/api/fs/browse/root")).status, 200);
  });

  await check("设置 → Hub 的接口收到不是对象的 JSON（null、数组）答 400", async () => {
    for (const [method, path] of [["POST", "/api/hub/connection/preview"], ["POST", "/api/hub/connection"], ["PATCH", "/api/hub/connection"],
      ["POST", "/api/hub/connection/feishu-link"], ["POST", "/api/hub/upload-web"]] as const) {
      for (const body of ["null", "[]", "3"]) {
        const reply = await call(local.port, method, path, { body, headers: { "content-type": "application/json" } });
        assert.equal(reply.status, 400, `${method} ${path} ${body} → ${reply.status} ${reply.text}`);
      }
    }
    const reply = await local.call("PATCH", "/api/hub/connection", { permissions: [] });
    assert.equal(reply.status, 400, `permissions 是数组 → ${reply.status}`);
  });

  await check("本机解绑：用机器私钥签了 /_hub/unbind，会话当场断，不再拨", async () => {
    const session = fake.session!;
    const sessionsBefore = fake.sessions;
    const unbound = await local.call("DELETE", "/api/hub/connection");
    assert.equal(unbound.status, 200, unbound.text);
    assert.equal(unbound.json().hubUnbound, true);
    const fingerprint = (await local.call("GET", "/api/hub/connection")).json().fingerprint;
    assert.deepEqual(fake.unbinds.at(-1), { fingerprint, verified: true });
    await waitFor("会话关掉", () => session.destroyed || session.closed, 3_000);
    await sleep(1_500);
    assert.equal(fake.sessions, sessionsBefore);
    assert.equal(await local.hubHealth(), null);
  });

  await check("绑定在途时另一处再绑：当场 409；这时断开并解绑：迟到的绑定作废，Hub 上刚换到的那条被解掉", async () => {
    await bindLocal(local, hubUrl, "CODE-2222");
    await local.waitHub((h) => h?.state === "connected", "隧道连上");
    const { pending } = await bindHeld("CODE-3333");
    const second = await local.call("POST", "/api/hub/connection", { hubUrl, code: "CODE-4444", acknowledged: true });
    assert.equal(second.status, 409, second.text);
    assert.match(second.json().error, /正在绑定/);
    const unbindsBefore = fake.unbinds.length;
    const unbound = await local.call("DELETE", "/api/hub/connection");
    assert.equal(unbound.status, 200, unbound.text);
    fake.release!();
    const late = await pending;
    assert.equal(late.status, 409, late.text);
    assert.match(late.json().error, /作废/);
    assert.equal(late.json().hubUnbound, true);
    assert.equal(fake.unbinds.length, unbindsBefore + 2, "解绑那一次 + 作废后把 Hub 上那条解掉");
    const view = (await local.call("GET", "/api/hub/connection")).json();
    assert.equal(view.bound, false, JSON.stringify(view));
    const sessionsNow = fake.sessions;
    await sleep(1_500);
    assert.equal(fake.sessions, sessionsNow, "作废的绑定没再拨");
  });

  await check("绑定在途时关掉经 Hub 访问：迟到的绑定不把它重新打开，Hub 上那条留着（本机还绑着它）", async () => {
    await bindLocal(local, hubUrl, "CODE-5555");
    await local.waitHub((h) => h?.state === "connected", "隧道连上");
    const { pending } = await bindHeld("CODE-6666");
    assert.equal((await local.call("PATCH", "/api/hub/connection", { enabled: false })).status, 200);
    const unbindsBefore = fake.unbinds.length;
    fake.release!();
    const late = await pending;
    assert.equal(late.status, 409, late.text);
    assert.equal(fake.unbinds.length, unbindsBefore, "本机还绑着这台 Hub，不去解");
    const view = (await local.call("GET", "/api/hub/connection")).json();
    assert.equal(view.bound, true);
    assert.equal(view.enabled, false, "还是关着");
    assert.equal(view.tunnel.state, "off");
    await local.call("PATCH", "/api/hub/connection", { enabled: true });
    await local.waitHub((h) => h?.state === "connected", "打开后连上");
    assert.equal((await local.call("DELETE", "/api/hub/connection")).status, 200);
  });

  await check("Hub 回 401：本机落「被拒」，写着 Hub 给的原因", async () => {
    fake.tunnel = "refuse";
    await bindLocal(local, hubUrl, "CODE-5678");
    const refused = await local.waitHub((h) => h?.state === "refused", "被拒");
    assert.match(refused.lastError, /Hub 拒绝了这台机器.*假 Hub/);
  });

  await check("Hub 回 426（Upgrade 被中间层吃掉）：退到 WebSocket 再拨，之后一直用它", async () => {
    fake.tunnel = "426";
    const dialsBefore = fake.dials.length;
    const health = await local.waitHub((h) => h?.state === "connected", "改走 WebSocket 连上", 70_000);
    assert.equal(health.transport, "ws");
    const tried = fake.dials.slice(dialsBefore);
    assert.ok(tried.some((d) => d.path === HUB_TUNNEL_PATH && d.status === 426), JSON.stringify(tried));
    assert.deepEqual(tried.at(-1), { path: HUB_TUNNEL_WS_PATH, status: 101 });
    assert.equal((await viaTunnel("GET", "/api/projects")).status, 200, "WebSocket 上照样能发请求");
    const dialsNow = fake.dials.length;
    fake.session!.destroy();
    await waitFor("断了重拨", () => fake.dials.length > dialsNow && liveSession());
    assert.ok(fake.dials.slice(dialsNow).every((d) => d.path === HUB_TUNNEL_WS_PATH), JSON.stringify(fake.dials.slice(dialsNow)));
  });

  await check("绑着 Hub、正在绑 Hub 都不让转多人；解绑后转了多人，绑定不收，看状态照样能看", async () => {
    const bound = await convertToMulti();
    assert.equal(bound.status, 409, bound.text);
    assert.match(bound.json().error, /绑着 Hub/);
    assert.equal((await local.call("DELETE", "/api/hub/connection")).status, 200);
    const { pending } = await bindHeld("CODE-7777");
    const binding = await convertToMulti();
    assert.equal(binding.status, 409, binding.text);
    assert.match(binding.json().error, /正在绑定 Hub/);
    fake.release!();
    assert.equal((await pending).status, 200, "转换被拒，这次绑定照常成");
    assert.equal((await local.call("DELETE", "/api/hub/connection")).status, 200);
    const converted = await convertToMulti();
    assert.equal(converted.status, 200, converted.text);
    const admin = { authorization: `Bearer ${converted.json().key}` };
    const view = await call(local.port, "GET", "/api/hub/connection", { headers: admin });
    assert.equal(view.status, 200, view.text);
    assert.equal(view.json().bound, false);
    const refused = await call(local.port, "POST", "/api/hub/connection", { headers: admin, body: { hubUrl, code: "CODE-8888", acknowledged: true } });
    assert.equal(refused.status, 409, refused.text);
    assert.match(refused.json().error, /只有自用的 Navi/);
  });
} finally {
  await local.stop();
  fake.session?.destroy();
  server.close();
  cleanup();
}

if (failures) {
  console.error(`\n${failures} 项失败`);
  process.exit(1);
}
console.log("\n全部通过");
process.exit(0);
