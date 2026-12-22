// test:hub-preview 共用：被预览的应用（替身）、在一台真本机 Navi 里摆一个开着预览的任务、像浏览器那样经 Hub 访问预览域名。
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders } from "node:http";
import type { Socket } from "node:net";
import { join } from "node:path";
import { http, scratch, sleep, type Reply } from "./hub-test-kit.js";
import type { LocalNavi } from "./hub-local-kit.js";

export const PREVIEW_HOST = "preview.navi.test";
export const PREVIEW_ORIGIN = `https://${PREVIEW_HOST}`;

export type App = { port: number; marker: string; streams: Set<unknown>; sockets: Set<Socket>; seen: () => IncomingHttpHeaders[]; close: () => Promise<void> };

/** 被预览的应用：一页 HTML、脚本、回显请求头、种一个会话 cookie、一直流的响应、升级后先打招呼再原样回声。 */
export async function startApp(marker: string): Promise<App> {
  const streams = new Set<unknown>();
  const sockets = new Set<Socket>();
  const seen: IncomingHttpHeaders[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers);
    const path = new URL(req.url!, "http://app").pathname;
    const send = (type: string, body: string) => { res.writeHead(200, { "content-type": type }); res.end(body); };
    if (path === "/app.js") return send("text/javascript", `import "/dep.js"; console.log(${JSON.stringify(marker)});`);
    if (path === "/raw.txt") return send("text/plain", marker);
    if (path === "/headers") return send("application/json", JSON.stringify({ marker, url: req.url, headers: req.headers }));
    if (path === "/echo") { res.writeHead(200, { "content-type": "application/octet-stream" }); req.pipe(res); return; }
    if (path === "/login") { res.writeHead(200, { "content-type": "text/plain", "set-cookie": "app_session=s3cret; Path=/; HttpOnly" }); res.end("ok"); return; }
    if (path === "/stream") {
      streams.add(res);
      res.once("close", () => streams.delete(res));
      res.writeHead(200, { "content-type": "text/event-stream" });
      let n = 0;
      const timer = setInterval(() => res.write(`data: ${++n}\n\n`), 100);
      res.once("close", () => clearInterval(timer));
      return;
    }
    send("text/html", `<!doctype html><html><head><title>${marker}</title></head><body><script src="/app.js"></script><iframe src="/frame"></iframe></body></html>`);
  });
  server.on("upgrade", (req, socket: Socket) => {
    seen.push(req.headers);
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.on("end", () => socket.destroy());
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    const protocol = req.headers["sec-websocket-protocol"];
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${protocol ? `Sec-WebSocket-Protocol: ${protocol}\r\n` : ""}\r\nhello:${marker};`);
    socket.on("data", (chunk) => (String(chunk) === "bye" ? socket.end("goodbye") : socket.write(chunk)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return {
    port: (server.address() as { port: number }).port, marker, streams, sockets, seen: () => seen,
    close: () => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

const holders = new Set<ChildProcess>();
export const releaseHolders = (): void => { for (const child of holders) child.kill("SIGKILL"); };

/** 同一份预览里的另一个服务。`gone` = 记录里写着在跑，进程其实已经没了。 */
export type Sibling = { id: string; port: number; status: "ready" | "failed"; gone?: boolean };

/** 在这台本机上建一个任务，摆一份「预览开着」的记录指向 app。回任务号。`pid` 是一个只负责活着的进程：本机停预览时会杀它。 */
export async function placePreview(label: string, local: LocalNavi, app: App, siblings: Sibling[] = []): Promise<string> {
  const repo = join(scratch, `${label}-repo`);
  mkdirSync(repo, { recursive: true });
  const project = await local.call("POST", "/api/projects", { name: `${label} 的项目`, repoPath: repo });
  assert.ok(project.status < 300, project.text);
  const task = await local.call("POST", "/api/tasks", { projectId: project.json().id, title: `${label} 的预览`, body: "" });
  assert.ok(task.status < 300, task.text);
  const taskId = task.json().id as string;
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e6)"], { stdio: "ignore" });
  holders.add(holder);
  const dir = join(scratch, `${label}-data`, "runs", taskId);
  mkdirSync(dir, { recursive: true });
  const url = `http://127.0.0.1:${app.port}/`;
  writeFileSync(join(dir, "preview.json"), JSON.stringify({
    taskId, cmd: "替身", pid: holder.pid, port: app.port, url, proxyToken: "fixture", gen: randomBytes(4).toString("hex"), state: "ready",
    startedAt: new Date().toISOString(), log: "", life: "task",
    services: [
      { id: "web", name: "web", cmd: "替身", pid: holder.pid, port: app.port, url, status: "ready" },
      ...siblings.map(({ id, port, status, gone }) => ({ id, name: id, cmd: "替身", pid: gone || status === "failed" ? 2 ** 30 : holder.pid, port, url: `http://127.0.0.1:${port}/`, status })),
    ],
  }));
  return taskId;
}

/** 真要从界面上起预览的任务：项目里配着一条能跑的预览命令。回任务号。 */
export async function placeStartable(label: string, local: LocalNavi, marker: string): Promise<string> {
  const repo = join(scratch, `${label}-startable`);
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "app.mjs"), `import { createServer } from "node:http";
createServer((req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<html><head></head><body>${marker}</body></html>"); })
  .listen(process.env.PORT, "127.0.0.1", () => console.log("http://127.0.0.1:" + process.env.PORT + "/"));
`);
  const project = await local.call("POST", "/api/projects", { name: `${label} 能起的项目`, repoPath: repo, previewCommand: "node app.mjs" });
  assert.ok(project.status < 300, project.text);
  const configured = await local.call("PATCH", `/api/projects/${project.json().id}`, { previewCommand: "node app.mjs" });
  assert.ok(configured.status < 300, configured.text);
  const task = await local.call("POST", "/api/tasks", { projectId: project.json().id, title: `${label} 能起的预览`, body: "", useWorktree: false });
  assert.ok(task.status < 300, task.text);
  const taskId = task.json().id as string;
  const done = await local.call("PATCH", `/api/tasks/${taskId}`, { status: "done" });
  assert.ok(done.status < 300, done.text);
  return taskId;
}

/** 预览页自己发的请求在浏览器里带的头：不透明源，算跨站。 */
export const FROM_PAGE = { origin: "null", "sec-fetch-site": "cross-site", "sec-fetch-dest": "empty" };

/** 打到 Hub 端口上、Host 写预览域名：和 nginx 转进来的一样。 */
export const onPreview = (port: number, path: string, headers: Record<string, string> = {}, options: { method?: string; body?: unknown } = {}): Promise<Reply> =>
  http(port, options.method ?? "GET", path, { headers: { host: PREVIEW_HOST, ...headers }, body: options.body });

/** 在地址栏里打开。 */
export const navigate = (port: number, path: string, cookie?: string): Promise<Reply> =>
  onPreview(port, path, { accept: "text/html", "sec-fetch-dest": "document", "sec-fetch-mode": "navigate", "sec-fetch-site": "none", ...(cookie ? { cookie } : {}) });

export const setCookies = (reply: Reply): string[] => [reply.headers["set-cookie"] ?? []].flat();

export type Opened = { nav: string; content: string; cookie: string };

/** 从主域名点开预览，走到页面显示出来。 */
export async function openPreview(hub: { port: number }, key: string, taskId: string, machine?: string): Promise<Opened> {
  const opened = await http(hub.port, "GET", `/api/tasks/${taskId}/preview/open/web${machine ? `?machine=${machine}` : ""}`, { headers: { authorization: `Bearer ${key}` } });
  assert.equal(opened.status, 302, opened.text);
  const url = new URL(String(opened.headers.location));
  assert.equal(url.origin, PREVIEW_ORIGIN, "跳到预览域名上");
  const page = await navigate(hub.port, url.pathname);
  assert.equal(page.status, 200, page.text);
  const content = [...page.text.matchAll(/\/preview\/[^/]+\/[a-f0-9]{80}\/web\//g)].map((m) => m[0]).find((path) => path !== url.pathname);
  assert.ok(content, `页面内容改写到了内容那条道上：${page.text.slice(0, 500)}`);
  return { nav: url.pathname, content: content!, cookie: setCookies(page)[0]!.split(";")[0]! };
}

export type Channel = { headers: IncomingHttpHeaders; key: string; say: (text: string) => void; heard: () => string; hears: (text: string) => Promise<void>; closed: Promise<void>; isClosed: () => boolean; end: () => void };

export function openSocket(port: number, path: string, headers: Record<string, string> = {}): Promise<Channel> {
  const key = randomBytes(16).toString("base64");
  return new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1", port, path, agent: false,
      headers: { host: PREVIEW_HOST, origin: "null", connection: "Upgrade", upgrade: "websocket", "sec-websocket-key": key, "sec-websocket-version": "13", ...headers },
    });
    req.on("response", (res) => { res.resume(); reject(new Error(`升级被拒：${res.statusCode}`)); });
    req.on("error", reject);
    req.on("upgrade", (res, socket, head) => {
      let text = head.toString("utf8");
      let gone = false;
      socket.on("error", () => {});
      socket.on("data", (chunk: Buffer) => { text += chunk; });
      const closed = new Promise<void>((done) => socket.once("close", () => { gone = true; done(); }));
      resolve({
        headers: res.headers, key, closed, isClosed: () => gone, heard: () => text, say: (what) => void socket.write(what), end: () => socket.destroy(),
        hears: async (what) => {
          for (let i = 0; i < 60 && !text.includes(what); i++) await sleep(50);
          assert.ok(text.includes(what), `没收到 ${what}，收到的是 ${JSON.stringify(text)}`);
        },
      });
    });
    req.end();
  });
}

export function openStream(port: number, path: string): Promise<{ status: number; heard: () => string; closed: Promise<void> }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, agent: false, headers: { host: PREVIEW_HOST, ...FROM_PAGE } }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("error", () => {});
      resolve({ status: res.statusCode ?? 0, heard: () => text, closed: new Promise((done) => res.once("close", () => done())) });
    });
    req.on("error", reject);
    req.end();
  });
}

export const within = (what: Promise<void>, why: string, ms = 4_000): Promise<void> => {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([what, new Promise<void>((_, reject) => { timer = setTimeout(() => reject(new Error(why)), ms); })]).finally(() => clearTimeout(timer));
};
