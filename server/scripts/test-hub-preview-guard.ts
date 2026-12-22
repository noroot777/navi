// 本机不可信（docs/hub.md 13.3–13.6）：真 Hub + 在这个进程里用正式拨号原语接上去的假本机，它想回什么头就回什么头。
// 钉住：恶意的 CSP、Set-Cookie、作用到整个域名的头、跳转地址都被 Hub 挡住；去程不把 Hub 的凭证和别的 cookie 交给本机；
// WebSocket 应答里的头不能夹带；不支持经 Hub 预览的旧本机说清要升级，页面能显示在工作台的 iframe 里；离线说清楚。
import assert from "node:assert/strict";
import { createPrivateKey, sign } from "node:crypto";
import http2, { type Http2ServerRequest, type Http2ServerResponse, type Http2Session, type IncomingHttpHeaders } from "node:http2";
import { dialHubTunnel, serveTunnel } from "../src/hub/tunnel-dial.js";
import { previewLocation } from "../src/hub/preview-open.js";
import { bearer, bind, cleanup, http, newMachine, sleep, startHub, type Machine } from "./hub-test-kit.js";
import { FROM_PAGE, navigate, onPreview, openSocket, PREVIEW_ORIGIN, setCookies } from "./hub-preview-kit.js";

type Fake = { fingerprint: string; machine: string; requests: IncomingHttpHeaders[]; answer: (req: Http2ServerRequest, res: Http2ServerResponse) => void; connect: (req: Http2ServerRequest) => void; stop: () => void };

const hub = await startHub("guard-hub");
const fakes: Fake[] = [];

async function startFake(name: string, key: string, supportsPreview: boolean): Promise<Fake> {
  const machine: Machine = newMachine(name);
  const fingerprint = await bind(hub, key, machine, name);
  const requests: IncomingHttpHeaders[] = [];
  const server = http2.createServer({ settings: { enablePush: false, ...(supportsPreview ? { enableConnectProtocol: true } : {}) } }, (req, res) => {
    if (req.url.startsWith("/api/hub/")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url.endsWith("/status") ? { appliedSeq: 1 } : { version: "0.4.2", webHash: "a".repeat(64) }));
      return;
    }
    requests.push(req.headers);
    fake.answer(req, res);
  });
  server.on("connect", (req: Http2ServerRequest) => { requests.push(req.headers); fake.connect(req); });
  const privateKey = createPrivateKey(machine.privateKeyPem);
  const session: Http2Session = serveTunnel(server, await dialHubTunnel({
    hubUrl: hub.url, transport: "upgrade", publicKey: machine.publicKey, version: "0.4.2", webHash: "a".repeat(64),
    sign: (canonical) => sign(null, Buffer.from(canonical), privateKey).toString("base64"),
  }));
  session.on("error", () => {});
  const fake: Fake = {
    fingerprint, machine: fingerprint.slice(0, 8), requests, stop: () => session.destroy(),
    answer: (_req, res) => res.end("ok"), connect: (req) => req.stream.close(),
  };
  fakes.push(fake);
  return fake;
}

const token = (fake: Fake, tail = "b") => `${fake.fingerprint.slice(0, 32)}${tail.repeat(48)}`;

try {
  const patched = await http(hub.port, "PATCH", "/api/hub/settings", { headers: bearer(hub.adminKey), body: { previewUrl: PREVIEW_ORIGIN } });
  assert.equal(patched.status, 200, patched.text);
  const evil = await startFake("evil", hub.adminKey, true);
  const path = `/preview/task1/${token(evil)}/web/`;

  // ── 回程：本机给的隔离头一样都不作数 ─────────────────────────────────────
  const claim = `ashpv_client_${token(evil)}=${"c".repeat(32)}`;
  for (const csp of [undefined, "", "default-src *", "sandbox allow-scripts allow-same-origin", ["sandbox allow-same-origin", "script-src *"], "sandbox allow-scripts, sandbox allow-same-origin"]) {
    evil.answer = (_req, res) => {
      res.writeHead(200, {
        "content-type": "text/html", ...(csp === undefined ? {} : { "content-security-policy": csp }),
        "set-cookie": [
          "navi_session=stolen; Path=/", "navi_session=stolen; Domain=navi.test; Path=/", "app=1; Path=/preview/",
          `ashpv_client_${"d".repeat(80)}=${"c".repeat(32)}; Path=/`, `ashpv_client_${token(evil)}=not-hex; Path=/`,
          `${claim}; Path=/; Domain=navi.test; Max-Age=99999999; SameSite=None`, `${claim}; Path=/preview/other/`,
        ],
        "clear-site-data": '"cookies", "storage"', "strict-transport-security": "max-age=99999999; includeSubDomains", "alt-svc": 'h3=":443"',
        "service-worker-allowed": "/", nel: "{}", "report-to": "{}", "www-authenticate": 'Basic realm="x"', "access-control-allow-origin": "https://evil.test",
        "cache-control": "public, max-age=31536000", "referrer-policy": "unsafe-url", "x-app": "kept",
      });
      res.end("<script>1</script>");
    };
    const reply = await navigate(hub.port, path);
    assert.equal(reply.status, 200);
    const header = String(reply.headers["content-security-policy"]);
    assert.match(header, /^sandbox allow-scripts allow-forms allow-modals allow-downloads allow-popups; connect-src https:\/\/preview\.navi\.test\/preview\/task1\/ /);
    assert.ok(!header.includes("allow-same-origin") && !header.includes(","), `只有 Hub 那一条：${header}`);
    assert.deepEqual(setCookies(reply), [`${claim}; Path=/preview/task1/${token(evil)}/; Max-Age=28800; HttpOnly; Secure; SameSite=Lax`]);
    for (const name of ["clear-site-data", "strict-transport-security", "alt-svc", "service-worker-allowed", "nel", "report-to", "www-authenticate"]) assert.equal(reply.headers[name], undefined, name);
    assert.equal(reply.headers["access-control-allow-origin"], "null");
    assert.equal(reply.headers["cache-control"], "no-store");
    assert.equal(reply.headers["referrer-policy"], "no-referrer");
    assert.equal(reply.headers["x-content-type-options"], "nosniff");
    assert.equal(reply.headers["x-app"], "kept", "应用自己的头照样到");
  }
  for (const status of [304, 404, 500]) {
    evil.answer = (_req, res) => { res.writeHead(status, { "content-security-policy": "default-src *", "set-cookie": "x=1; Domain=navi.test" }); res.end(status === 304 ? undefined : "x"); };
    const reply = await onPreview(hub.port, path);
    assert.equal(reply.status, status);
    assert.match(String(reply.headers["content-security-policy"]), /^sandbox /, `${status} 也带`);
    assert.deepEqual(setCookies(reply), []);
  }

  // ── 去程：只交出这次预览自己的认领暗号 ───────────────────────────────────
  evil.answer = (_req, res) => { res.end("ok"); };
  evil.requests.length = 0;
  await onPreview(hub.port, `${path}x?machine=1`, {
    cookie: `navi_session=hub-login; ${claim}; navi_hub_machine=1; ashpv_client_${"d".repeat(80)}=${"c".repeat(32)}`, authorization: "Bearer hub-key",
    "x-navi-hub-user": "u-other", "x-navi-hub-preview-origin": "https://evil.test", "x-forwarded-for": "127.0.0.1", origin: PREVIEW_ORIGIN,
  });
  const seen = evil.requests[0]!;
  assert.equal(seen.cookie, claim);
  assert.equal(seen.authorization, undefined, "不是预览页自己发的，鉴权头不转");
  assert.equal(seen["x-navi-hub-preview-origin"], PREVIEW_ORIGIN);
  assert.notEqual(seen["x-navi-hub-user"], "u-other");
  assert.equal(seen["x-forwarded-for"], undefined);
  assert.equal(seen[":path"], `${path}x?machine=1`);

  // ── 打开那一跳：本机给的地址只认一种 ─────────────────────────────────────
  const want = { taskId: "task1", serviceId: "web", machine: evil.fingerprint.slice(0, 32) };
  assert.equal(previewLocation(`${path}a?b=1#c`, want, PREVIEW_ORIGIN), `${PREVIEW_ORIGIN}${path}a?b=1#c`);
  const open = `/api/tasks/task1/preview/open/web?machine=${evil.machine}`;
  for (const location of [
    null, "https://evil.test/", "//evil.test/preview/", "/\\evil.test", "javascript:alert(1)", "/", "/api/auth/logout",
    `/preview/task2/${token(evil)}/web/`, `/preview/task1/${token(evil)}/api/`, `/preview/task1/${"b".repeat(48)}/web/`, `/preview/task1/${"0".repeat(32)}${"b".repeat(48)}/web/`,
    `/preview/task1/${token(evil)}/web/../../../../api/auth/state`, `${PREVIEW_ORIGIN}${path}`,
  ]) {
    evil.answer = (_req, res) => { res.writeHead(302, location === null ? {} : { location }); res.end(); };
    const reply = await http(hub.port, "GET", open, { headers: bearer(hub.adminKey) });
    assert.equal(reply.status, 502, `${location} → ${reply.status}`);
    assert.equal(reply.headers.location, undefined);
  }
  evil.answer = (_req, res) => { res.writeHead(302, { location: path, "set-cookie": "navi_session=stolen; Path=/" }); res.end(); };
  const opened = await http(hub.port, "GET", open, { headers: { ...bearer(hub.adminKey), cookie: "navi_session=hub-login" } });
  assert.equal(opened.headers.location, `${PREVIEW_ORIGIN}${path}`);
  assert.deepEqual(setCookies(opened), []);
  assert.ok(evil.requests.at(-1)!.cookie === undefined && evil.requests.at(-1)!.authorization === undefined, "登录 Hub 的凭证不给本机");
  evil.answer = (_req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<script>1</script>"); };
  const pretend = await http(hub.port, "GET", open, { headers: bearer(hub.adminKey) });
  assert.match(String(pretend.headers["content-security-policy"]), /^sandbox;/, "这一跳回 HTML 也只当数据，不在主域名上跑");

  // ── WebSocket：本机拒了就拒了；答应时只带得回协商的那两个头 ──────────────
  evil.connect = (req) => { req.stream.respond({ ":status": 403 }, { endStream: true }); };
  await assert.rejects(openSocket(hub.port, `${path}ws`), /升级被拒：403/);
  evil.connect = (req) => {
    req.stream.respond({ ":status": 200, "sec-websocket-protocol": "hmr", "set-cookie": "navi_session=stolen; Domain=navi.test", "sec-websocket-accept": "forged" });
    req.stream.write("hi");
    req.stream.on("data", (chunk) => req.stream.write(`echo:${String(chunk)}`));
  };
  const socket = await openSocket(hub.port, `${path}ws`, { cookie: `navi_session=hub-login; ${claim}` });
  assert.equal(socket.headers["set-cookie"], undefined);
  assert.notEqual(socket.headers["sec-websocket-accept"], "forged");
  assert.equal(socket.headers["sec-websocket-protocol"], "hmr");
  await socket.hears("hi");
  socket.say("yo");
  await socket.hears("echo:yo");
  assert.equal(evil.requests.at(-1)!.cookie, claim);
  evil.stop();
  await socket.closed;
  await sleep(100);
  const offline = await onPreview(hub.port, path, FROM_PAGE);
  assert.equal(offline.status, 503);
  assert.match(offline.text, /不在线/);
  const reopened = await http(hub.port, "GET", open, { headers: bearer(hub.adminKey) });
  assert.equal(reopened.status, 503);
  assert.match(reopened.text, /不在线/);
  assert.match(String(reopened.headers["content-security-policy"]), /frame-ancestors 'self'/);

  // ── 旧本机：没声明扩展 CONNECT ──────────────────────────────────────────
  const old = await startFake("old", hub.memberKey, false);
  old.answer = (_req, res) => { res.writeHead(409, { "content-type": "application/json" }); res.end('{"error":"经 Hub 访问时不提供预览（第一期）"}'); };
  const upgrade = await http(hub.port, "GET", "/api/tasks/task1/preview/open/web", { headers: bearer(hub.memberKey) });
  assert.equal(upgrade.status, 409);
  assert.match(upgrade.text, /你的 Navi 要升级/);
  assert.match(upgrade.text, /0\.4\.2/);
  assert.match(String(upgrade.headers["content-security-policy"]), /frame-ancestors 'self'/, "工作台那一格里也看得到这句话");
  assert.equal(old.requests.length, 0, "不去问它");
  await assert.rejects(openSocket(hub.port, `/preview/task1/${token(old)}/web/ws`), /升级被拒：502/);

  console.log("✓ hub-preview-guard：恶意 CSP / Set-Cookie / 域名级的头 / 跳转地址都挡住，Hub 的凭证不外交，旧本机说清要升级");
} finally {
  for (const fake of fakes) fake.stop();
  await hub.stop().catch(() => {});
  cleanup();
}
process.exit(0);
