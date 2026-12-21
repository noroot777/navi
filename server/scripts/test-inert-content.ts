// 同源端出「别人写的东西」的三处安全边界。
//
//   ① 附件(`/api/uploads/:file`)与任务工作区原始字节(`/api/tasks/:id/file/raw`):agent 写的
//      SVG / HTML 单独开在标签页里,不能以 navi 的源跑脚本 —— 一律 sandbox CSP + nosniff,
//      HTML 不会被端成 text/html;PDF 与音视频只给 nosniff(浏览器拿自带查看器摊开它们,
//      文档 CSP 会把查看器取字节那一下也拦掉)。这一段还用真 Chrome 顶层打开一遍:SVG 的
//      脚本不跑,音频能加载出时长(审查第 1 轮实测:套了 sandbox 的音视频停在 0:00)。
//   ② `/api/open-local`:别的网站用一张 `<img>`(GET)或一个跨站表单(POST)打进回环,
//      不能让系统默认程序打开项目里的文件。GET 一律 405;跨站的 POST 在鉴权闸上 403。
//      同站 POST 能走到路由本身(用白名单外的路径,回 400 —— 测试里绝不真的打开东西)。
//   ③ `/review/*` 目录页:文件名、目录名插进 HTML 前转义。
//
// 一律走真 HTTP 打进 `authGate → 路由`:open-local 认的是对端地址,进程内派发没有连接。
//
// 跑法(自带临时库): npm -w server run test:inert-content
import "./isolated-data.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { Agent, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { chromeLaunchOptions } from "../../web/scripts/chrome-path.mjs";
import { releaseTmpDb, requireTmpDb } from "./tmp-db.js";

const stage = mkdtempSync(join(tmpdir(), "navi-inert-content-"));
const repo = join(stage, "repo");
const work = join(stage, "work");
const reviewRoot = join(stage, "review");
process.env.NAVI_DB = join(stage, "inert-content.db");
process.env.NAVI_UPLOADS_DIR = join(stage, "uploads");
process.env.NAVI_REVIEW_ROOT = reviewRoot;
delete process.env.NAVI_LOCAL_ONLY;
requireTmpDb("test-inert-content");

// 碰库的模块一律 await import:静态 import 会被提升到设 NAVI_DB 之前。
const { db, ensureSchema } = await import("../src/db/index.js");
const { projects, sessions, tasks } = await import("../src/db/schema.js");
const { UPLOADS_DIR } = await import("../src/paths.js");
const mode = await import("../src/auth/mode.js");
const { Hono } = await import("hono");
const { serve } = await import("@hono/node-server");
const { authGate } = await import("../src/auth/middleware.js");
const { mountUploadRoutes } = await import("../src/upload-routes.js");
const { mountFileRoutes } = await import("../src/file-routes.js");
const { mountLocalOpenRoutes } = await import("../src/local-open-routes.js");
const { mountReviewVideos } = await import("../src/review-videos.js");
const { SANDBOX_CSP } = await import("../src/inert-content.js");

await ensureSchema();
await mode.setInstanceMode("single", "");

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><script>document.documentElement.setAttribute("data-executed", "1"); fetch("/api/tasks")</script></svg>`;
const HTML = `<!doctype html><script>fetch("/api/tasks")</script>`;
mkdirSync(UPLOADS_DIR, { recursive: true });
for (const [name, body] of [["abcdefghijkl-evil.svg", SVG], ["abcdefghijkl-page.html", HTML], ["abcdefghijkl-shot.png", "png"], ["abcdefghijkl-doc.pdf", "%PDF-1.4"]]) {
  writeFileSync(join(UPLOADS_DIR, name), body);
}
mkdirSync(work, { recursive: true });
mkdirSync(repo, { recursive: true });
writeFileSync(join(work, "evil.svg"), SVG);
writeFileSync(join(work, "page.html"), HTML);
writeFileSync(join(work, "page.xhtml"), HTML);
writeFileSync(join(work, "doc.pdf"), "%PDF-1.4");
writeFileSync(join(work, "clip.mp4"), "mp4");
writeFileSync(join(work, "song.mp3"), "mp3");
// 一秒钟 8kHz 单声道 16 位静音:浏览器真能解出时长的最小音频,不用另装 ffmpeg 生成。
const rate = 8000;
const wav = Buffer.alloc(44 + rate * 2);
wav.write("RIFF", 0); wav.writeUInt32LE(36 + rate * 2, 4); wav.write("WAVE", 8);
wav.write("fmt ", 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
wav.write("data", 36); wav.writeUInt32LE(rate * 2, 40);
writeFileSync(join(work, "sound.wav"), wav);
// 项目里一份「交给默认程序就会执行」的东西:跨站打开它是 ② 要挡住的那一下。
const script = join(repo, "run.command");
writeFileSync(script, "#!/bin/sh\necho pwned\n");

const at = new Date().toISOString();
await db.insert(projects).values({ id: "p", name: "inert", repoPath: repo, createdAt: at });
await db.insert(tasks).values({ id: "t", projectId: "p", title: "产物", createdAt: at, updatedAt: at });
await db.insert(sessions).values({ id: "s", taskId: "t", role: "single", agentType: "claude", executor: "claude", cwd: work, startedAt: at });

const hostile = process.platform === "win32" ? "a&b'c.mp4" : `<img src=x onerror=alert(1)>&"'.mp4`;
const hostileDir = process.platform === "win32" ? "d&'ir" : `"><svg onload=alert(1)>`;
mkdirSync(join(reviewRoot, hostileDir), { recursive: true });
writeFileSync(join(reviewRoot, hostile), "mp4");
writeFileSync(join(reviewRoot, hostileDir, "clip.mp4"), "mp4");

const api = new Hono();
mountUploadRoutes(api);
mountFileRoutes(api);
mountLocalOpenRoutes(api);
const app = new Hono();
app.use("*", authGate());
app.route("/api", api);
mountReviewVideos(app);

const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }) as Server;
await new Promise<void>((resolve) => (server.listening ? resolve() : server.once("listening", () => resolve())));
const port = (server.address() as { port: number }).port;
const direct = new Agent();

type Res = { status: number; headers: Record<string, string | string[] | undefined>; text: string };
function call(path: string, opts: { method?: string; headers?: Record<string, string> } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: opts.method ?? "GET", agent: direct, headers: opts.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

function assertInert(res: Res, label: string): void {
  assert.equal(res.status, 200, `${label}: ${res.text}`);
  assert.equal(res.headers["content-security-policy"], SANDBOX_CSP, `${label} 必须钉在 sandbox 里`);
  assert.equal(res.headers["x-content-type-options"], "nosniff", `${label} 必须禁止嗅探`);
  assert.doesNotMatch(String(res.headers["content-type"]), /html/i, `${label} 不能被端成 HTML`);
}

try {
  // ① 附件
  const uploadSvg = await call("/api/uploads/abcdefghijkl-evil.svg");
  assertInert(uploadSvg, "附件 SVG");
  assert.equal(uploadSvg.headers["content-type"], "image/svg+xml", "SVG 照旧是图片,<img> 里照常显示");
  assertInert(await call("/api/uploads/abcdefghijkl-page.html"), "附件 HTML");
  assertInert(await call("/api/uploads/abcdefghijkl-shot.png"), "附件 PNG");
  const uploadPdf = await call("/api/uploads/abcdefghijkl-doc.pdf");
  assert.equal(uploadPdf.headers["x-content-type-options"], "nosniff");
  assert.equal(uploadPdf.headers["content-security-policy"], undefined, "PDF 不进 sandbox,否则 Chrome 拒绝渲染");

  // ① 任务工作区原始字节
  const raw = (path: string) => call(`/api/tasks/t/file/raw?path=${encodeURIComponent(path)}`);
  const rawSvg = await raw("evil.svg");
  assertInert(rawSvg, "工作区 SVG");
  assert.equal(rawSvg.headers["content-type"], "image/svg+xml");
  assert.equal(rawSvg.text, SVG, "字节原样,只是不让它跑");
  assertInert(await raw("page.html"), "工作区 HTML");
  assertInert(await raw("page.xhtml"), "工作区 XHTML");
  const rawPdf = await raw("doc.pdf");
  assert.equal(rawPdf.status, 200);
  assert.equal(rawPdf.headers["content-type"], "application/pdf");
  assert.equal(rawPdf.headers["x-content-type-options"], "nosniff");
  assert.equal(rawPdf.headers["content-security-policy"], undefined, "文件查看器用 <iframe> 摊 PDF,sandbox 会让它变成一张屏蔽页");
  for (const [path, mime] of [["clip.mp4", "video/mp4"], ["song.mp3", "audio/mpeg"], ["sound.wav", "audio/wav"]]) {
    const media = await raw(path);
    assert.equal(media.status, 200, `${path}: ${media.text}`);
    assert.equal(media.headers["content-type"], mime);
    assert.equal(media.headers["x-content-type-options"], "nosniff", `${path} 同样禁止嗅探`);
    assert.equal(media.headers["content-security-policy"], undefined, `${path} 不套文档 CSP,否则顶层打开播不了`);
  }
  const ranged = await call("/api/tasks/t/file/raw?path=evil.svg", { headers: { range: "bytes=0-9" } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers["content-security-policy"], SANDBOX_CSP, "206 那一档同样钉在 sandbox 里");

  // ① 真浏览器顶层打开:响应头对了不等于行为对了,两头都要看见
  const browserServer = await chromium.launchServer(await chromeLaunchOptions());
  try {
    const browser = await chromium.connect(browserServer.wsEndpoint());
    const page = await browser.newPage();
    const origin = `http://127.0.0.1:${port}`;
    for (const path of ["/api/uploads/abcdefghijkl-evil.svg", "/api/tasks/t/file/raw?path=evil.svg"]) {
      await page.goto(origin + path);
      assert.equal(await page.evaluate(() => document.documentElement.getAttribute("data-executed")), null, `${path} 里的脚本不能跑`);
    }
    await page.goto(`${origin}/api/tasks/t/file/raw?path=sound.wav`);
    const duration = await page.waitForFunction(() => {
      const media = document.querySelector("video, audio") as HTMLMediaElement | null;
      return media && media.readyState >= 1 ? media.duration : null;
    }, undefined, { timeout: 10_000 }).then((handle) => handle.jsonValue());
    assert.ok(Math.abs(Number(duration) - 1) < 0.1, `顶层打开的音频要能加载出时长,实际 ${duration}`);
  } finally {
    await browserServer.kill();
  }

  // ② open-local
  const openUrl = `/api/open-local?path=${encodeURIComponent(script)}`;
  const viaImg = await call(openUrl, { headers: { "sec-fetch-site": "cross-site", "sec-fetch-dest": "image" } });
  assert.equal(viaImg.status, 405, `跨站 <img> 的 GET 不能打开任何东西: ${viaImg.text}`);
  const plainGet = await call(openUrl);
  assert.equal(plainGet.status, 405, "GET 本身就不再是打开的方式");
  assert.equal(plainGet.headers.allow, "POST");
  const crossPost = await call(openUrl, { method: "POST", headers: { "sec-fetch-site": "cross-site", origin: "https://evil.example" } });
  assert.equal(crossPost.status, 403, `跨站 POST 在闸上被拒: ${crossPost.text}`);
  const oldBrowserPost = await call(openUrl, { method: "POST", headers: { origin: "https://evil.example" } });
  assert.equal(oldBrowserPost.status, 403, `没有 Sec-Fetch-Site 的老浏览器靠 Origin 判: ${oldBrowserPost.text}`);
  const sameSite = await call(`/api/open-local?path=${encodeURIComponent(join(stage, "outside.txt"))}`, {
    method: "POST", headers: { "sec-fetch-site": "same-origin", origin: `http://127.0.0.1:${port}` },
  });
  assert.equal(sameSite.status, 400, `同站 POST 过得了闸、到得了路由(白名单外的路径由路由拒): ${sameSite.text}`);

  // ③ /review/ 目录页
  const listing = await call("/review/");
  assert.equal(listing.status, 200, listing.text);
  assert.match(String(listing.headers["content-security-policy"]), /default-src 'none'/, "目录页不需要脚本");
  assert.ok(!listing.text.includes(hostile), "文件名不能原样插进 HTML");
  // encodeURIComponent 不编码 `'`,它在属性里再经一道 HTML 转义。
  assert.ok(listing.text.includes(`href="/review/${encodeURIComponent(hostile).replaceAll("'", "&#39;")}"`), "链接按 URL 编码");
  if (process.platform !== "win32") assert.ok(listing.text.includes("&lt;img src=x onerror=alert(1)&gt;&amp;&quot;&#39;.mp4"), "显示的名字是转义过的");
  const nested = await call(`/review/${encodeURIComponent(hostileDir)}/`);
  assert.equal(nested.status, 200, nested.text);
  assert.ok(!nested.text.includes(hostileDir), "目录名同样不能原样插进 HTML");
  assert.ok(nested.text.includes(`href="/review/${encodeURIComponent(hostileDir).replaceAll("'", "&#39;")}/clip.mp4"`), "子目录里的链接按段编码");

  console.log("✓ inert-content:附件与工作区的 SVG/HTML 钉在 sandbox 里、音视频与 PDF 照常能看,open-local 只收同站 POST,/review 目录页转义");
} finally {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await releaseTmpDb();
  rmSync(stage, { recursive: true, force: true });
}
process.exit(0);
