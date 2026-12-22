// 手机经 Hub、名下有好几台电脑的真界面（docs/hub.md 6.5）。先在仓库根 `npm run build:mobile`，再跑：
// cd mobile && npm run test:hub-machines-ui
// 拿 mobile/dist 接一台假 Hub，用 headless Chrome 走：旧连接升级上来（一台 / 多台）、选一台并记住、离线横幅点名并切走、
// 草稿留在原来那台、切走又切回来改过之后旧的提交才成功、切换时旧那台的应答还在路上、从某一页直接打开、问不到名单、第一期的 Hub 升级并改绑、开着任务页时被解绑、重名。两台上特意放同一个任务号，串了就看得出来。
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { access, mkdir, readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { chromeLaunchOptions } from "../../web/scripts/chrome-path.mjs";

const DIST = fileURLToPath(new URL("../dist", import.meta.url));
const BASE = "/mobile/app";
const SHOTS = process.env.HUB_MACHINES_SHOTS;
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css", ".ttf": "font/ttf", ".png": "image/png" };
await access(join(DIST, "index.html")).catch(() => { throw new Error("没有 mobile/dist：先在仓库根跑 npm run build:mobile"); });

const at = "2026-12-21T08:07:00.000Z";
const row = (id, name, more = {}) => ({
  id, name, fingerprint: id.repeat(8), shortFingerprint: id, online: true, lastSeenAt: at, version: "0.3.12", boundAt: at, ...more,
});
const MAC = row("aaaa1111", "书房 Mac");
const WIN = row("bbbb2222", "台式机");
const project = (m) => ({
  id: "p1", name: `${m.name}的项目`, repoPath: "/tmp/p1", browserCdpDomains: [], createdAt: at,
  health: { exists: true, isRepo: true }, myRole: "admin", useWorktreeDefault: true,
});
const task = (m) => ({
  id: "t1", projectId: "p1", title: `${m.id} 上的任务`, body: "", mode: "single", status: "done", agentType: "codex", parentId: null,
  groupId: null, executorId: null, model: null, reasoningEffort: null, archived: false, workflowMode: "free", stage: "none",
  labels: [], createdAt: at, updatedAt: new Date().toISOString(), endedAt: at, question: null, resumePrompt: null,
});
const asking = (m) => ({
  ...task(m), id: "t2", title: `${m.id} 上的提问`, status: "paused", endedAt: null, question: "用哪一个端口？", questionOptions: [], questionItems: null,
});

const hub = { machines: [], seen: [], hold: null, held: 0, post: null, list: null, old: false, denied: false };
const server = createServer(async (request, response) => {
  const url = new URL(request.url, "http://localhost");
  const reply = (status, body) => {
    response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    response.end(JSON.stringify(body));
  };
  if (!url.pathname.startsWith("/api/")) {
    const rel = normalize(url.pathname.replace(BASE, "")).replace(/^(\.\.[/\\])+/, "");
    const wanted = /^\/task\/[^/]+$/.test(rel) ? ["/task/[id].html"] : rel === "/" ? ["/index.html"] : [rel, `${rel}.html`];
    for (const path of wanted) {
      const body = await readFile(join(DIST, path)).catch(() => null);
      if (!body) continue;
      response.writeHead(200, { "content-type": TYPES[extname(path)] ?? "application/octet-stream" });
      response.end(body);
      return;
    }
    response.writeHead(404).end();
    return;
  }
  if (hub.denied) return reply(401, { error: "请先登录" });
  if (url.pathname === "/api/hub/machines") {
    await hub.list;
    return hub.old ? reply(404, { error: "not found" }) : reply(200, hub.machines);
  }
  if (hub.old && url.pathname === "/api/auth/state") return reply(200, { mode: "multi", workplace: "local", user: { id: "me", name: "我" }, hub: { online: true } });
  if (hub.old && url.pathname === "/api/hub/bindings") {
    return reply(200, hub.machines.map((m) => ({
      userId: "me", userName: "我", fingerprint: m.fingerprint, shortFingerprint: m.id, machineName: m.name, boundAt: at, lastSeenAt: at, lastVersion: m.version,
    })));
  }
  hub.seen.push(`${request.method} ${url.pathname}${url.search}`);
  const id = url.searchParams.get("machine");
  if (!hub.machines.length) return reply(503, { error: "", hubOffline: true, bound: false, lastSeen: null });
  if (id === null && hub.machines.length > 1) return reply(409, { error: "", hubMachine: "unspecified" });
  const machine = id === null ? hub.machines[0] : hub.old ? hub.machines[0] : hub.machines.find((m) => m.id === id);
  if (!machine) return reply(409, { error: "", hubMachine: "unknown" });
  if (!machine.online) return reply(503, { error: "", hubOffline: true, bound: true, lastSeen: { at: machine.lastSeenAt, version: machine.version } });
  if (hub.hold?.id === machine.id) { hub.held += 1; await hub.hold.until; }
  const path = url.pathname;
  if (request.method === "POST") {
    await hub.post;
    return reply(200, path === "/api/tasks" ? { ...task(machine), id: "t9" } : { answered: true, message: null, scheduled: true });
  }
  if (path === "/api/agents/detect") return reply(200, [{ type: "codex", bin: "codex", available: true, path: "/bin/codex", version: "1", resident: false }]);
  if (path === "/api/projects") return reply(200, [project(machine)]);
  if (path === "/api/tasks") return reply(200, [task(machine), asking(machine)]);
  if (path === "/api/tasks/t1") return reply(200, task(machine));
  if (path === "/api/tasks/t2") return reply(200, asking(machine));
  if (path === "/api/skills") return reply(200, { skills: [], cliCommands: [] });
  if (/\/review$/.test(path)) return reply(200, { rounds: [] });
  if (/\/branches$/.test(path)) return reply(200, { branches: ["main"], current: "main" });
  return reply(200, []);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

let browser;
try {
  if (SHOTS) await mkdir(SHOTS, { recursive: true });
  browser = await chromium.launch(await chromeLaunchOptions());
  // 旧版本存下的样子：地址、key、连法，没有「哪一台」。
  const open = async (machines, route = "/") => {
    hub.machines = machines;
    hub.seen = [];
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.on("pageerror", (error) => assert.fail(error.message));
    await page.addInitScript((stored) => {
      for (const [key, value] of Object.entries(stored)) if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
    }, { "navi.baseURL": origin, "navi.connection": "hub", "navi.apiKey": "navi_old" });
    await page.goto(`${origin}${BASE}${route}`);
    return page;
  };
  const shot = (page, name) => (SHOTS ? page.screenshot({ path: join(SHOTS, `${name}.png`) }) : null);
  const see = (page, text) => page.getByText(text, { exact: true }).filter({ visible: true }).first().waitFor();
  const press = (page, name) => page.getByRole("button", { name }).filter({ visible: true }).first().click();
  const reply = (page) => page.getByLabel("回复这个任务").filter({ visible: true }).first();

  // —— 一台：不用选，不提名字，编号照带 ——
  {
    const page = await open([MAC]);
    await see(page, "aaaa1111 上的任务");
    assert.equal(await page.getByRole("button", { name: /^当前电脑/ }).count(), 0, "只有一台：界面和以前一样");
    assert.ok(hub.seen.length && hub.seen.every((line) => line.includes("machine=aaaa1111")), hub.seen.join("\n"));
    await shot(page, "one");
    await page.context().close();
  }

  // —— 从「新建任务」直接打开，名单还没回来：先不给写；回来了写下的，离开再打开还在 ——
  const body = (page) => page.getByPlaceholder("要这个 agent 做什么…").filter({ visible: true }).first();
  {
    let answer;
    hub.list = new Promise((resolve) => { answer = resolve; });
    const page = await open([MAC], "/new");
    await page.getByRole("progressbar").first().waitFor();
    assert.equal(await body(page).count(), 0, "还不知道是哪台：表单不挂");
    hub.list = null;
    answer();
    await body(page).fill("刚打开就写的");
    assert.ok(hub.seen.some((line) => line.includes("/api/agents/detect?machine=aaaa1111")), "只拉一次的那几样没有白发");
    await page.evaluate((home) => { history.replaceState(null, "", home); dispatchEvent(new PopStateEvent("popstate")); }, `${BASE}/`);
    await see(page, "aaaa1111 上的任务");
    await press(page, "新建任务");
    await body(page).waitFor();
    assert.equal(await body(page).inputValue(), "刚打开就写的");
    await page.context().close();
  }
  {
    const page = await open([MAC, WIN], "/new");
    await see(page, "选一台电脑");
    assert.equal(new URL(page.url()).pathname, `${BASE}/`, "得先选：退回列表页去选");
    await page.context().close();
  }

  // —— 问不到名单：说原因，能去设置；通了自己往下走 ——
  {
    hub.denied = true;
    const page = await open([MAC], "/new");
    await page.getByText(/^这把 key 不能用了/).waitFor();
    await shot(page, "denied");
    await press(page, "去设置");
    await page.getByRole("button", { name: "测试并保存" }).waitFor();
    await page.goto(`${origin}${BASE}/`);
    await page.getByText(/^这把 key 不能用了/).waitFor();
    hub.denied = false;
    await see(page, "aaaa1111 上的任务");
    await page.context().close();
  }

  // —— 第一期的 Hub：写了一半，Hub 升级、账号改绑到另一台 ——
  {
    hub.old = true;
    const page = await open([MAC]);
    await see(page, "aaaa1111 上的任务");
    await press(page, "新建任务");
    await body(page).fill("只给书房 Mac 的草稿");
    hub.old = false;
    hub.machines = [WIN];
    await page.getByText("「书房 Mac」已经从你的账号解绑。").waitFor();
    await press(page, "台式机，在线");
    await see(page, "bbbb2222 上的任务");
    await press(page, "新建任务");
    await body(page).waitFor();
    assert.equal(await body(page).inputValue(), "", "写给书房 Mac 的不出现在台式机上");
    await page.goBack();
    hub.machines = [MAC, WIN];
    await press(page, "当前电脑：台式机，换一台");
    await press(page, "书房 Mac，在线");
    await see(page, "aaaa1111 上的任务");
    await press(page, "新建任务");
    await body(page).waitFor();
    assert.equal(await body(page).inputValue(), "只给书房 Mac 的草稿", "还在它自己名下");
    await page.context().close();
  }

  // —— 多台 ——
  const page = await open([{ ...MAC, online: false }, WIN]);
  await see(page, "选一台电脑");
  await see(page, "书房 Mac");
  assert.deepEqual(hub.seen, [], "没选之前不发业务请求");
  await shot(page, "pick");
  hub.machines = [MAC, WIN];
  await press(page, /^台式机/);
  await see(page, "bbbb2222 上的任务");
  await page.reload();
  await see(page, "bbbb2222 上的任务");
  await page.getByRole("button", { name: "当前电脑：台式机，换一台" }).waitFor();
  await shot(page, "list");
  assert.ok(hub.seen.every((line) => line.includes("machine=bbbb2222")), "再打开：还是上次那台");

  // 答到一半、新建写到一半，先退出去：都还在（下面切走再切回来接着看）。
  const answer = page.getByLabel("问题答复").filter({ visible: true }).first();
  await page.getByText("bbbb2222 上的提问").first().click();
  await answer.fill("先用 80");
  await page.goBack();
  await page.goto(`${origin}${BASE}/`);
  await see(page, "bbbb2222 上的提问");
  await page.getByText("bbbb2222 上的提问").first().click();
  await answer.waitFor();
  assert.equal(await answer.inputValue(), "", "整页重开 = 关掉 app：草稿只在内存里");
  await answer.fill("先用 8080");
  await page.goBack();
  await press(page, "新建任务");
  await body(page).fill("给台式机的新任务");
  await page.goBack();

  // 写一半回复，这台掉线：横幅点名，就地切到在线的那台。
  await page.getByText("bbbb2222 上的任务").first().click();
  await reply(page).fill("写给台式机的半句话");
  hub.machines = [MAC, { ...WIN, online: false }];
  await page.getByText(/^「台式机」不在线，上次在线是/).filter({ visible: true }).first().waitFor();
  await shot(page, "offline");
  await press(page, "切到「书房 Mac」");
  await see(page, "aaaa1111 上的任务");
  assert.equal(new URL(page.url()).pathname, `${BASE}/`, "任务页是上一台的，一起收掉");
  assert.equal(await page.getByText(/不在线，上次/).filter({ visible: true }).count(), 0);
  await page.getByText("aaaa1111 上的任务").first().click();
  await reply(page).waitFor();
  assert.equal(await reply(page).inputValue(), "", "同一个任务号，另一台上看不到那半句");
  await page.goBack();
  await page.getByText("aaaa1111 上的提问").first().click();
  await answer.waitFor();
  assert.equal(await answer.inputValue(), "", "答复同样");
  await page.goBack();
  await press(page, "新建任务");
  await body(page).waitFor();
  assert.equal(await body(page).inputValue(), "", "新建也同样");
  await page.goBack();

  // 切回去，正好还有应答在路上。
  hub.machines = [MAC, WIN];
  let release;
  hub.hold = { id: MAC.id, until: new Promise((resolve) => { release = resolve; }) };
  hub.held = 0;
  while (!hub.held) await page.waitForTimeout(50);
  await press(page, "当前电脑：书房 Mac，换一台");
  await page.getByRole("button", { name: "书房 Mac，在线" }).waitFor();
  await page.waitForTimeout(400);
  await shot(page, "switch");
  await press(page, "台式机，在线");
  await see(page, "bbbb2222 上的任务");
  hub.hold = null;
  release();
  await page.waitForTimeout(300);
  assert.equal(await page.getByText("aaaa1111 上的任务").filter({ visible: true }).count(), 0, "旧那台晚到的列表不盖上来");
  await page.getByText("bbbb2222 上的任务").first().click();
  await reply(page).waitFor();
  assert.equal(await reply(page).inputValue(), "写给台式机的半句话", "草稿还在原来那台上");
  await page.goBack();
  await page.getByText("bbbb2222 上的提问").first().click();
  await answer.waitFor();
  assert.equal(await answer.inputValue(), "先用 8080");
  await page.goBack();
  await press(page, "新建任务");
  await body(page).waitFor();
  assert.equal(await body(page).inputValue(), "给台式机的新任务");

  // 提交还没回来就切走，切回来改成别的，旧的提交这才成功：后来写的不能被它带走；没改过的照样收掉。
  const late = async ({ enter, field, submit, text }) => {
    await enter();
    let answerNow;
    hub.post = new Promise((resolve) => { answerNow = resolve; });
    const posted = page.waitForRequest((r) => r.method() === "POST");
    await submit();
    await posted;
    await page.goBack();
    await press(page, "当前电脑：台式机，换一台");
    await press(page, "书房 Mac，在线");
    await see(page, "aaaa1111 上的任务");
    await press(page, "当前电脑：书房 Mac，换一台");
    await press(page, "台式机，在线");
    await see(page, "bbbb2222 上的任务");
    await enter();
    await field().waitFor();
    if (text) await field().fill(text);
    const arrived = page.waitForResponse((r) => r.request().method() === "POST");
    hub.post = null;
    answerNow();
    await arrived;
    await page.waitForTimeout(300);
    assert.equal(await field().inputValue(), text);
    await page.goBack();
  };
  await page.goBack();
  const making = {
    enter: () => press(page, "新建任务"),
    field: () => body(page),
    submit: async () => { await press(page, "仅创建"); await press(page, "创建任务"); },
  };
  const answering = {
    enter: () => page.getByText("bbbb2222 上的提问").filter({ visible: true }).first().click(),
    field: () => answer,
    submit: () => press(page, "发送答复"),
  };
  for (const text of ["切回来以后新写的", ""]) {
    await late({ ...making, text });
    await late({ ...answering, text });
  }
  await page.getByText("bbbb2222 上的任务").filter({ visible: true }).first().click();
  await reply(page).waitFor();

  // 开着任务页时被解绑：说清是哪台，剩一台也等人选。
  hub.machines = [{ ...MAC, name: "台式机" }, row("cccc3333", "台式机")];
  await page.getByText("「台式机」已经从你的账号解绑。").filter({ visible: true }).waitFor();
  await page.getByRole("button", { name: "台式机 · aaaa1111，在线" }).waitFor();
  await shot(page, "gone");
  hub.machines = [MAC];
  await page.getByRole("button", { name: "书房 Mac，在线" }).waitFor();
  hub.seen = [];
  await page.waitForTimeout(5500);
  assert.deepEqual(hub.seen, [], "没选之前不发，也不自己换过去");
  await press(page, "书房 Mac，在线");
  await see(page, "aaaa1111 上的任务");

  hub.machines = [];
  await see(page, "还没有电脑");
  await page.getByText(/^「书房 Mac」已经从你的账号解绑。在 Hub 网页的/).waitFor();
  await shot(page, "none");
  hub.machines = [WIN];
  await press(page, "台式机，在线");
  await see(page, "bbbb2222 上的任务");
  console.log("PASS hub machines UI: old connections upgrade in place, the pick is remembered, the offline banner names the machine and switches, drafts stay with their machine, late answers are dropped, and unbinding returns to the picker");
} finally {
  await browser?.close();
  server.closeAllConnections();
  server.close();
}
