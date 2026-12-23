// 任务做出来的网页经 Hub 打开（docs/hub.md 3.5；server/src/page-token.ts、hub/page-host.ts）。真 Hub + 同一个账号名下的两台真本机：
//
//   · 真浏览器：嵌在工作台里、在新标签页里，单机和双机，网页引用的样式（相对和根路径）、脚本、图片都加载得到，
//     点页面里的链接也打得开；页面脚本读不到工作区里别的文件，也读不了 Hub 的接口；
//   · 不带登录的请求只放页面引用得到的那几类文件：`.env`、`.json`、`.md`、在顶层打开一律 401；
//   · 令牌改一个字、换一个任务都拒；直连签的拿到 Hub 上、经 Hub 签的拿到直连上都不认；
//   · 登录了但那台不在自己名下的打不开；关掉「允许经 Hub 访问」再打开，之前的地址作废。
//
// 跑法：npm -w server run test:hub-page
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type Frame, type Page } from "playwright-core";
import { chromeLaunchOptions } from "../../web/scripts/chrome-path.mjs";
import { bindLocal, startLocalNavi, writeWebRoot, type LocalNavi } from "./hub-local-kit.js";
import { bearer, cleanup, http, scratch, startHub } from "./hub-test-kit.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
/** 工作台里那个 iframe 的 sandbox（web/src/files/FileViewer.tsx）。 */
const SANDBOX = "allow-scripts allow-forms allow-popups allow-modals";

const closers: Array<() => unknown> = [cleanup];

/** 一台本机：项目里摆一份引用了各种资源的网页，建一个任务。 */
async function placePage(label: string, local: LocalNavi): Promise<string> {
  const repo = join(scratch, `${label}-repo`);
  mkdirSync(join(repo, "site", "assets"), { recursive: true });
  const put = (path: string, body: string | Buffer) => writeFileSync(join(repo, "site", path), body);
  put("index.html", `<!doctype html><title>${label}</title><link rel="stylesheet" href="./style.css"><link rel="stylesheet" href="/assets/root.css">
<h1>原样</h1><p>正文</p><img id="logo" src="./logo.png"><a href="./about.html">关于</a><script src="./app.js"></script>`);
  put("about.html", `<!doctype html><title>关于</title><link rel="stylesheet" href="./style.css"><h1>关于 ${label}</h1>`);
  put("style.css", "h1{color:rgb(1, 2, 3)}");
  put("assets/root.css", "p{color:rgb(4, 5, 6)}");
  put("app.js", `document.querySelector("h1").textContent = "脚本跑了 ${label}";`);
  put("logo.png", PNG);
  put("face.woff2", "x");
  put("data.json", "{}");
  put("notes.md", "# 笔记");
  put(".env", "SECRET=1");
  const project = await local.call("POST", "/api/projects", { name: label, repoPath: repo });
  assert.ok(project.status < 300, project.text);
  const task = await local.call("POST", "/api/tasks", { projectId: project.json().id, title: label, body: "", useWorktree: false });
  assert.ok(task.status < 300, task.text);
  return task.json().id;
}

/** 从页面里的链接点过去的那一页：打得开，也照样有样式。 */
async function aboutLooksRight(frame: Frame | Page, label: string): Promise<void> {
  await frame.locator("h1", { hasText: `关于 ${label}` }).waitFor();
  await frame.waitForLoadState("load");
  assert.equal(await frame.locator("h1").evaluate((el) => getComputedStyle(el).color), "rgb(1, 2, 3)");
}

async function pageLooksRight(frame: Frame | Page, label: string, how: string): Promise<void> {
  await frame.locator("h1", { hasText: `脚本跑了 ${label}` }).waitFor({ timeout: 15_000 });
  await frame.waitForLoadState("load");
  const seen = await frame.evaluate(() => ({
    h1: getComputedStyle(document.querySelector("h1")!).color,
    p: getComputedStyle(document.querySelector("p")!).color,
    logo: (document.querySelector("#logo") as HTMLImageElement).naturalWidth,
    origin: self.origin,
  }));
  assert.deepEqual(seen, { h1: "rgb(1, 2, 3)", p: "rgb(4, 5, 6)", logo: 1, origin: "null" }, how);
}

try {
  const hub = await startHub("page-hub");
  closers.push(() => hub.stop());
  const webRoot = join(scratch, "page-web");
  writeWebRoot(webRoot, "0.9.0", "page");
  const start = async (label: string) => {
    const local = await startLocalNavi(label, webRoot);
    closers.push(() => local.stop());
    const taskId = await placePage(label, local);
    const code = (await http(hub.port, "POST", "/api/hub/bind-code", { headers: bearer(hub.adminKey) })).json().code;
    const fingerprint = (await bindLocal(local, hub.url, code)).fingerprint as string;
    await local.waitHub((h) => h?.state === "connected", "隧道连上", 30_000);
    return { local, label, taskId, machine: fingerprint.slice(0, 8), fingerprint };
  };
  type Machine = Awaited<ReturnType<typeof start>>;
  const pageUrlOf = async (m: Machine, key = hub.adminKey) => {
    const reply = await http(hub.port, "GET", `/api/tasks/${m.taskId}/file?path=site/index.html&machine=${m.machine}`, { headers: bearer(key) });
    assert.equal(reply.status, 200, reply.text);
    return reply.json().pageUrl as string;
  };
  const anon = (path: string, dest?: string) => http(hub.port, "GET", path, dest ? { headers: { "sec-fetch-dest": dest, "sec-fetch-site": "cross-site" } } : {});

  const first = await start("甲机");
  const browser: Browser = await chromium.launch(await chromeLaunchOptions());
  closers.push(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const login = await context.request.post(`${hub.url}/api/auth/login`, { data: { key: hub.adminKey }, headers: { origin: hub.url } });
  assert.equal(login.status(), 200, await login.text());

  /** 嵌着看一次、在新标签页看一次，都点一次页面里的链接。 */
  const lookAt = async (m: Machine, how: string) => {
    const url = `${await pageUrlOf(m)}?machine=${m.machine}`;
    await context.route("**/parent", (route) => route.fulfill({ contentType: "text/html; charset=utf-8", body: `<!doctype html><iframe name="page" sandbox="${SANDBOX}" src="${url}"></iframe>` }));
    const parent = await context.newPage();
    await parent.goto(`${hub.url}/parent`);
    const frame = parent.frame("page")!;
    await pageLooksRight(frame, m.label, `${how}：嵌在工作台里`);
    const peek = (path: string) => frame.evaluate((target) => fetch(target).then((r) => r.text(), () => "拦下了"), path);
    assert.equal(await peek("./data.json"), "拦下了", "页面脚本读不到工作区里别的文件");
    assert.equal(await peek("./app.js"), "拦下了", "给它放行的那几类也只能加载、读不到内容");
    assert.equal(await peek("/api/projects"), "拦下了", "更读不了接口");
    await frame.locator("a").click();
    await aboutLooksRight(frame, m.label);

    const tab = await context.newPage();
    await tab.goto(hub.url + url);
    await pageLooksRight(tab, m.label, `${how}：新标签页`);
    await tab.locator("a").click();
    await aboutLooksRight(tab, m.label);
    await parent.close();
    await tab.close();
    await context.unroute("**/parent");
  };

  await lookAt(first, "名下一台");
  const second = await start("乙机");
  await lookAt(first, "名下两台，看甲机的");
  await lookAt(second, "名下两台，看乙机的");
  console.log("✓ 单机、双机，嵌着看和新标签页：样式、脚本、图片都在，页面里的链接点得开，脚本读不到别的文件");

  // ── 不带登录放行到哪儿为止 ──────────────────────────────────────────────────
  const index = await pageUrlOf(first);
  const beside = (file: string) => index.replace(/index\.html$/, file);
  const style = await anon(beside("style.css"), "style");
  assert.equal(style.status, 200);
  assert.equal(style.headers["referrer-policy"], "no-referrer");
  assert.match(String(style.headers["content-security-policy"]), /^sandbox (?!.*allow-same-origin)/);
  const font = await http(hub.port, "GET", beside("face.woff2"), { headers: { origin: "null", "sec-fetch-dest": "font", "sec-fetch-site": "cross-site" } });
  assert.deepEqual([font.status, font.headers["access-control-allow-origin"]], [200, "null"], "字体恒定走 CORS，这个头要原样带回来");
  for (const file of ["data.json", "notes.md", ".env", "%2Eenv", "assets"]) {
    assert.equal((await anon(beside(file), "empty")).status, 401, `不登录不给：${file}`);
    assert.equal((await anon(beside(file), "image")).status, 401, `换个说法要也不给：${file}`);
  }
  assert.equal((await anon(index, "document")).status, 401, "随手发出去的链接，没登录的人在浏览器里打不开");
  const old = await http(hub.port, "GET", index, { headers: { "upgrade-insecure-requests": "1" } });
  assert.equal(old.status, 401, "不发 Sec-Fetch-* 的老浏览器也一样");
  assert.equal((await http(hub.port, "POST", index, { body: {} })).status, 401, "只放读");
  assert.equal((await http(hub.port, "GET", index, { headers: { ...bearer(hub.adminKey), "sec-fetch-dest": "document" } })).status, 200, "本人不带机器编号也找得到是哪台");
  assert.equal((await http(hub.port, "GET", index, { headers: { ...bearer(hub.memberKey), "sec-fetch-dest": "document" } })).status, 503, "别人登录了、名下没绑机器：打不开");
  assert.equal((await http(hub.port, "GET", `/api/tasks/${first.taskId}/file?path=site/index.html`, { headers: bearer(hub.adminKey) })).status, 409, "别的接口照旧要说清是哪台");
  console.log("✓ 不登录只给页面引用得到的几类文件；数据、文本、顶层打开、写都要登录，而且得是自己名下那台");

  // ── 令牌 ───────────────────────────────────────────────────────────────────
  const token = /\/page\/([^/]+)\//.exec(index)![1]!;
  const flip = (at: number) => token.slice(0, at) + (token[at] === "0" ? "1" : "0") + token.slice(at + 1);
  assert.equal((await anon(beside("style.css").replace(token, flip(71)), "style")).status, 403, "签名改一个字");
  assert.equal((await anon(beside("style.css").replace(token, flip(39)), "style")).status, 403, "过期时间改一个字");
  assert.equal((await anon(beside("style.css").replace(token, flip(0)), "style")).status, 404, "指向没绑过的机器");
  assert.equal((await anon(beside("style.css").replace(token, second.fingerprint.slice(0, 32) + token.slice(32)), "style")).status, 403, "指到另一台机器");
  assert.equal((await anon(beside("style.css").replace(first.taskId, second.taskId), "style")).status, 403, "换一个任务");
  const direct = (await first.local.call("GET", `/api/tasks/${first.taskId}/file?path=site/index.html`)).json().pageUrl as string;
  assert.equal((await first.local.call("GET", direct)).status, 200, "在那台电脑上打开照旧");
  assert.equal((await first.local.call("GET", index)).status, 403, "经 Hub 签的，直连不认");
  assert.equal((await anon(direct.replace("index.html", "style.css"), "style")).status, 401, "直连签的（老版本机签的也是这种），Hub 不替它免登录");
  assert.equal((await http(hub.port, "GET", `${direct}?machine=${first.machine}`, { headers: bearer(hub.adminKey) })).status, 403, "登录了拿它来，本机也不认");

  // ── 收回 ───────────────────────────────────────────────────────────────────
  const switchTo = async (enabled: boolean) => {
    const reply = await first.local.call("PATCH", "/api/hub/connection", { enabled });
    assert.equal(reply.status, 200, reply.text);
  };
  await switchTo(false);
  assert.equal((await anon(beside("style.css"), "style")).status, 503, "关掉「允许经 Hub 访问」，当场打不开");
  await switchTo(true);
  await first.local.waitHub((h) => h?.state === "connected", "再连上", 30_000);
  assert.equal((await anon(beside("style.css"), "style")).status, 403, "再打开开关，之前的地址也不会活过来");
  await lookAt(first, "重新打开文件");
  console.log("✓ 令牌改不了、换不了机器和任务，和直连的互不相认；关掉经 Hub 访问后作废，重新打开文件就好");
} finally {
  for (const close of closers.reverse()) await close();
}
