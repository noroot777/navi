// 工作台里嵌着的预览（docs/hub.md 13.5），真浏览器：真 Hub + 真本机 Navi，前面一台 https 反代把主域名和预览域名都转给 Hub
// （和 nginx 一样），父页面用工作台那个 iframe 的 sandbox 和同一个打开地址。
//
// 为什么非得真浏览器：沙箱里那一帧的请求带什么 `Sec-Fetch-Dest`、认领 cookie 带不带得回来，手写请求头猜不准
// （第 1 轮审查：手写的都是顶层导航，漏了内嵌的预览登录不上）。
//
// 钉住：在里面登录以后，下一次请求、刷新、应用自己改地址以后再刷新、页内跳转、表单跳转、弹出的窗口、WebSocket 都还是登录着的；
// 这一帧的地址和新窗口的地址被别的浏览器拿去打开，都坐不进这个会话。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, request, type IncomingMessage } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { join } from "node:path";
import { chromium, type BrowserContext, type Frame, type Page } from "playwright-core";
import { chromeLaunchOptions } from "../../web/scripts/chrome-path.mjs";
import { bindLocal, startLocalNavi, writeWebRoot } from "./hub-local-kit.js";
import { placePreview, releaseHolders, type App } from "./hub-preview-kit.js";
import { bearer, cleanup, http, scratch, startHub } from "./hub-test-kit.js";

/** 工作台里那个 iframe 的 sandbox，从源码里读，改了这里跟着变。 */
const SANDBOX = /sandbox="([^"]+)"/.exec(readFileSync(new URL("../../web/src/preview-workspace/PreviewWorkspace.tsx", import.meta.url), "utf8"))![1]!;

const page = (path: string) => `<!doctype html><html><head><title>${path}</title></head><body><h1 id="path">${path}</h1>
<a id="link" href="/linked">跳转</a><form id="form" method="post" action="/submit"><button>提交</button></form></body></html>`;
const app = createServer((req, res) => {
  const path = new URL(req.url!, "http://app").pathname;
  if (path === "/login") { res.writeHead(200, { "set-cookie": "demo=yes; Path=/; HttpOnly" }); return void res.end("ok"); }
  if (path === "/who") return void res.end(req.headers.cookie ?? "没登录");
  if (path === "/reset") { res.writeHead(205); return void res.end(); }
  if (path === "/submit") { req.resume(); res.writeHead(303, { location: "/submitted" }); return void res.end(); }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(page(path));
});
app.on("upgrade", (req: IncomingMessage, socket: Socket) => {
  const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  const text = Buffer.from(req.headers.cookie ?? "none");
  socket.on("error", () => {});
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.write(Buffer.concat([Buffer.from([0x81, text.length]), text]));
});
await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));

const gitOpenssl = join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "usr", "bin", "openssl.exe");
execFileSync(process.platform === "win32" && existsSync(gitOpenssl) ? gitOpenssl : "openssl", [
  "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "tls.key", "-out", "tls.pem", "-days", "2", "-subj", "/CN=navi.localhost",
], { cwd: scratch, stdio: "pipe" });

const hub = await startHub("browser-hub");
const webRoot = join(scratch, "browser-web");
writeWebRoot(webRoot, "0.9.0", "browser");
const local = await startLocalNavi("browser-local", webRoot);
const front = createTlsServer({ key: readFileSync(join(scratch, "tls.key")), cert: readFileSync(join(scratch, "tls.pem")) });
const browserServer = await chromium.launchServer(await chromeLaunchOptions());
const browser = await chromium.connect(browserServer.wsEndpoint());
try {
  const taskId = await placePreview("browser-local", local, { port: (app.address() as AddressInfo).port } as App);
  const code = (await http(hub.port, "POST", "/api/hub/bind-code", { headers: bearer(hub.adminKey) })).json().code;
  const machine = ((await bindLocal(local, hub.url, code)).fingerprint as string).slice(0, 8);
  await local.waitHub((h) => h?.state === "connected", "隧道连上", 30_000);
  const openPath = `/api/tasks/${taskId}/preview/open/web?machine=${machine}`;

  const upstream = (req: IncomingMessage) => request({
    host: "127.0.0.1", port: hub.port, path: req.url, method: req.method, agent: false, headers: { ...req.headers, "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.9" },
  });
  front.on("request", (req, res) => {
    if (req.url === "/parent") {
      res.writeHead(200, { "content-type": "text/html" });
      return void res.end(`<!doctype html><iframe name="preview" style="width:900px;height:500px" sandbox="${SANDBOX}" referrerpolicy="no-referrer" src="${openPath}"></iframe>`);
    }
    const out = upstream(req);
    out.on("response", (reply) => { res.writeHead(reply.statusCode!, reply.headers); reply.pipe(res); });
    out.on("error", () => res.destroy());
    req.pipe(out);
  });
  front.on("upgrade", (req: IncomingMessage, socket: Socket) => {
    socket.on("error", () => {});
    const out = upstream(req);
    out.on("error", () => socket.destroy());
    out.on("response", () => socket.destroy());
    out.on("upgrade", (reply, back, head) => {
      const lines = reply.rawHeaders.reduce((text, part, i) => text + part + (i % 2 ? "\r\n" : ": "), "");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines}\r\n`);
      if (head.length) socket.write(head);
      back.on("error", () => socket.destroy());
      back.pipe(socket).pipe(back);
    });
    out.end();
  });
  await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
  const { port } = front.address() as AddressInfo;
  const main = `https://navi.localhost:${port}`;
  const origin = `https://preview.navi.localhost:${port}`;
  const set = await http(hub.port, "PATCH", "/api/hub/settings", { headers: bearer(hub.adminKey), body: { previewUrl: origin } });
  assert.equal(set.status, 200, set.text);
  const login = await http(hub.port, "POST", "/api/auth/login", { body: { key: hub.adminKey } });
  const [name, value] = [login.headers["set-cookie"]!].flat()[0]!.split(";")[0]!.split("=") as [string, string];

  const person = async (signedIn: boolean): Promise<BrowserContext> => {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    if (signedIn) await context.addCookies([{ name, value, url: main, httpOnly: true, secure: true, sameSite: "Lax" }]);
    return context;
  };
  const who = (frame: Frame | Page) => frame.evaluate(async () => (await fetch("/who")).text());
  const at = async (frame: Frame | Page, path: string) => { await frame.waitForFunction((want) => document.querySelector("#path")?.textContent === want, path); };

  const me = await person(true);
  const workspace = await me.newPage();
  await workspace.goto(`${main}/parent`);
  const frame = workspace.frame({ name: "preview" })!;
  await at(frame, "/");
  assert.equal(new URL(frame.url()).origin, origin);
  assert.equal(await who(frame), "没登录");
  await frame.evaluate(() => fetch("/login"));
  assert.equal(await who(frame), "demo=yes", "内嵌的预览里登录以后，下一次请求还是没登录");
  console.log("  ✓ 内嵌的预览登录得上");

  const reload = async () => { await Promise.all([workspace.waitForEvent("framenavigated"), frame.evaluate(() => { setTimeout(() => location.reload()); })]); };
  await reload();
  await at(frame, "/");
  assert.equal(await who(frame), "demo=yes", "刷新（热更新的整页刷新也是它）以后会话没了");
  await frame.evaluate(() => history.pushState(null, "", "/deep?tab=1"));
  await reload();
  await at(frame, "/deep");
  assert.equal(await who(frame), "demo=yes", "应用改过地址再刷新，会话没了");
  await frame.click("#link");
  await at(frame, "/linked");
  assert.equal(await who(frame), "demo=yes", "页内跳转以后会话没了");
  await frame.click("#form button");
  await at(frame, "/submitted");
  assert.equal(await who(frame), "demo=yes", "表单跳转以后会话没了");
  console.log("  ✓ 刷新、改地址后刷新、页内跳转、表单跳转，会话都在");

  const greeting = await frame.evaluate(() => new Promise<string>((resolve, reject) => {
    const socket = new WebSocket("/ws");
    socket.onmessage = (event) => { resolve(String(event.data)); socket.close(); };
    socket.onerror = () => reject(new Error("WebSocket 没连上"));
  }));
  assert.equal(greeting, "demo=yes", "WebSocket 也带着应用的会话");
  assert.equal(await frame.evaluate(async () => (await fetch("/reset", { method: "POST" })).status), 205, "应用回的 205 原样到");
  const [popup] = await Promise.all([
    workspace.waitForEvent("popup"),
    frame.evaluate(() => { const link = document.querySelector<HTMLAnchorElement>("#link")!; link.target = "_blank"; link.click(); }),
  ]);
  await at(popup, "/linked");
  assert.equal(await who(popup), "demo=yes", "从预览里弹出来的窗口还是同一个人");
  assert.notEqual(new URL(popup.url()).pathname.split("/")[3], new URL(frame.url()).pathname.split("/")[3], "弹出来的窗口有地址栏，不能写着内容那个 token");
  console.log("  ✓ WebSocket、205、弹出的窗口");

  const other = await person(false);
  for (const [what, address] of [["这一帧的地址", frame.url()], ["弹出窗口的地址", popup.url()]] as const) {
    const stranger = await other.newPage();
    await stranger.goto(address);
    await at(stranger, "/" + new URL(address).pathname.split("/").slice(5).join("/"));
    assert.equal(await who(stranger), "没登录", `${what}被别的浏览器拿去，坐进了会话`);
  }
  assert.equal(await who(frame), "demo=yes", "别人打开过以后，自己的会话还在");
  console.log("  ✓ 地址被别的浏览器拿去打开，坐不进这个会话");
  console.log("✓ hub-preview-browser");
} finally {
  await browserServer.kill();
  releaseHolders();
  await local.stop();
  await hub.stop();
  front.closeAllConnections();
  front.close();
  app.closeAllConnections();
  app.close();
  cleanup();
}
process.exit(0);
