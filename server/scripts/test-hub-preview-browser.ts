// 工作台里嵌着的预览（docs/hub.md 13.5），真浏览器：场子见 hub-preview-browser-kit.ts。
//
// 为什么非得真浏览器：沙箱里那一帧的请求带什么 `Sec-Fetch-Dest`、认领 cookie 带不带得回来，手写请求头猜不准
// （第 1 轮审查：手写的都是顶层导航，漏了内嵌的预览登录不上）。
//
// 钉住：在里面登录以后，下一次请求、刷新、应用自己改地址以后再刷新、页内跳转、表单跳转、弹出的窗口、WebSocket 都还是登录着的；
// 这一帧的地址和新窗口的地址被别的浏览器拿去打开，都坐不进这个会话。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import type { Frame, Page } from "playwright-core";
import { onStage } from "./hub-preview-browser-kit.js";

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

await onStage(app, async ({ hub, person }) => {
  const who = (frame: Frame | Page) => frame.evaluate(async () => (await fetch("/who")).text());
  const at = async (frame: Frame | Page, path: string) => { await frame.waitForFunction((want) => document.querySelector("#path")?.textContent === want, path); };

  const me = await person(true);
  const workspace = await me.newPage();
  await workspace.goto(await hub.parent());
  const frame = workspace.frame({ name: "preview" })!;
  await at(frame, "/");
  assert.equal(new URL(frame.url()).origin, hub.origin);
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
});
process.exit(0);
