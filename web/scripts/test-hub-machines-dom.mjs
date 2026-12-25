// 名下有几台电脑时的界面（docs/hub.md 6.7、第 8 节），真浏览器、真组件，Hub 的接口打桩：
//   · 切换入口：两台起才有，一台、直接开在本机上都没有；说得出当前是哪台，列出全部、离线的带上次在线；重名才带编号；
//     点一台整页换到它的首页、不带现在的任务地址；Cmd+点击和行尾图标开新标签页，这一页不动；
//   · 标题带机器名；切走再切回来草稿还在，不会摆到另一台上；离开会丢东西时先问；
//   · 页顶那一句：当前这台离线（另一台在线 / 全都离线）、当前这台被解绑（还有别的 / 一台不剩）各说各的、各给去处；
//   · 「绑定本机」卡：逐台列、解绑前说清是哪台、解哪台都留在这一页；绑第一台直接打开它（离开会丢东西照样先问），再绑
//     一台只多一行；别处绑的电脑不算这个码绑成了；
//   · 改名：点名字就地改，回车 / 点别处存，Esc、没改都不存，清空用回电脑自己的名字，没存成字还在；旧 Hub 不给改；
//   · 浏览器不让存东西：草稿存不下，换一台之前先问；
//   · 手机宽度下不横向溢出。
//
// 跑法：npm -w web run test:hub-machines-dom
import assert from "node:assert/strict";
import { launchChrome, startWebServer } from "./dom-stage.mjs";
import { settlePage, waitUntil } from "./wait-until.mjs";

const web = await startWebServer();
const [A, B, C, D] = ["aaaa1111", "bbbb2222", "cccc3333", "dddd4444"];
const seen = new Date(Date.now() - 3 * 3_600_000).toISOString();
const machine = (id, name, patch = {}) => ({
  id, name, reportedName: name, fingerprint: id.padEnd(64, "0"), shortFingerprint: "ABCD-EFGH-ABCD-EFGH-ABCD", online: true, lastSeenAt: seen, version: "0.6.0", boundAt: "2026-12-20T00:00:00Z", ...patch,
});
const FIXTURE = "/scripts/fixtures/hub-machines.html";

let browser;
try {
  browser = await launchChrome();

  /** 开一个浏览器身份：`hub.machines` 就是 Hub 那边的账本，改了下一次读就变。 */
  const open = async (machines, options = {}) => {
    const hub = { machines, viaHub: options.viaHub ?? true, reads: 0, code: { state: "waiting" }, renames: [], refuse: false };
    const context = await browser.newContext({ viewport: options.viewport ?? { width: 1280, height: 720 } });
    if (options.noStorage) {
      await context.addInitScript(() => Object.defineProperty(window, "sessionStorage", { get() { throw new DOMException("denied", "SecurityError"); } }));
    }
    const errors = [];
    context.on("weberror", (error) => errors.push(error.error().message));
    await context.route("**/api/**", (route) => {
      const url = new URL(route.request().url());
      const json = (status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
      if (url.pathname === "/api/auth/state") {
        const asked = url.searchParams.get("machine");
        const row = hub.machines.find((one) => one.id === asked);
        const pick = !hub.machines.length ? "unbound" : row ? "ok" : asked ? "unknown" : hub.machines.length === 1 ? "ok" : "unspecified";
        const here = row ?? (pick === "ok" ? hub.machines[0] : null);
        return json(200, {
          mode: hub.viaHub ? "multi" : "single", workplace: "local", needsSetup: false, needsAccessKey: false, needsOnboarding: false, localOnly: false, desktopApp: false,
          rootDir: null, homeDir: null, user: hub.viaHub ? { id: "u1", name: "张三", role: "admin" } : null,
          ...(hub.viaHub ? { hub: {
            bound: hub.machines.length > 0, pick, machine: here && { id: here.id, name: here.name }, online: !!here?.online, version: here?.version ?? null,
            webHash: null, lastSeen: here?.lastSeenAt ?? null, transport: null, since: null, webOnHub: true, hubVersion: "0.6.0",
          } } : {}),
        });
      }
      if (url.pathname === "/api/hub/machines") { hub.reads += 1; return json(200, hub.machines); }
      if (url.pathname === "/api/hub/bind-code") return json(200, { id: "c1", code: "ABCD-2345", expiresAt: new Date(Date.now() + 600_000).toISOString() });
      if (url.pathname === "/api/hub/bind-code/c1") return json(200, hub.code);
      if (url.pathname.startsWith("/api/hub/bindings/") && route.request().method() === "PATCH") {
        const { name } = route.request().postDataJSON();
        hub.renames.push(name);
        if (hub.refuse) return json(500, { error: "Hub 忙" });
        const row = hub.machines.find((one) => one.fingerprint === url.pathname.split("/").at(-1));
        const next = { ...row, name: name || row.reportedName };
        hub.machines = hub.machines.map((one) => (one === row ? next : one));
        return json(200, next);
      }
      if (url.pathname.startsWith("/api/hub/bindings/") && route.request().method() === "DELETE") {
        hub.machines = hub.machines.filter((one) => one.fingerprint !== url.pathname.split("/").at(-1));
        return json(200, { ok: true });
      }
      return json(404, { error: "没有打桩" });
    });
    // 换过去的那一页：只要知道去了哪里。
    await context.route((url) => url.pathname === "/" || url.pathname === "/hub", (route) =>
      route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><meta charset='utf-8'><title>到了</title>" }));
    const page = await context.newPage();
    const visit = async (query) => {
      await page.goto(`${web.origin}${FIXTURE}${query}`);
      await page.waitForFunction(() => !!window.__ask && !!document.querySelector("#root > *"));
      await settlePage(page);
    };
    await visit(options.query ?? `?machine=${A}&task=t1`);
    return { hub, context, page, visit, errors };
  };
  const at = (page) => { const url = new URL(page.url()); return url.pathname + url.search; };
  const switcher = (page) => page.locator(".machine-switcher");
  const rows = (page) => page.locator(".machine-menu__row").allInnerTexts().then((all) => all.map((text) => text.replace(/\s+/g, " ").trim()));
  const notice = (page) => page.locator(".hub-notice");
  const ask = async (page) => { await page.evaluate(() => window.__ask()); await settlePage(page); };

  // ── 一台、直接开在本机上：什么都不多 ─────────────────────────────────────────────
  for (const [what, options] of [["只有一台", {}], ["直接开在本机上", { viaHub: false, query: "?task=t1" }]]) {
    const { hub, page, context } = await open([machine(A, "公司 Mac")], options);
    if (options.viaHub !== false) await waitUntil(() => hub.reads > 0);
    await settlePage(page);
    assert.equal(await switcher(page).count(), 0, `${what}：没有切换入口`);
    assert.equal(await page.title(), "Navi", what);
    assert.equal(await notice(page).count(), 0, what);
    if (options.viaHub === false) assert.equal(hub.reads, 0, "不经 Hub 不去问");
    await context.close();
  }

  // ── 两台都在线：看得出是哪台、切过去是首页、草稿不丢 ───────────────────────────────────
  {
    const { page, context, visit, errors } = await open([machine(A, "公司 Mac"), machine(B, "家里 PC")]);
    await switcher(page).waitFor();
    assert.equal((await switcher(page).innerText()).trim(), "公司 Mac");
    assert.equal(await page.title(), "公司 Mac · Navi");
    await switcher(page).click();
    assert.deepEqual(await rows(page), ["公司 Mac", "家里 PC"], "在线的不多写，不重名不带编号");
    const target = page.locator(".machine-menu a").first();
    assert.equal(await target.getAttribute("href"), `/?machine=${B}`, "落在那台的首页，不带现在的任务");
    assert.ok(await target.evaluate((node) => node === document.activeElement), "菜单一开焦点在能去的第一台上");
    await page.keyboard.press("Escape");
    assert.ok(await switcher(page).evaluate((node) => node === document.activeElement));

    await page.getByLabel("任务说明").fill("写了一半");
    // 两种开新标签页的点法，这一页都不动。
    for (const click of [
      () => page.locator(".machine-menu a").first().click({ modifiers: ["ControlOrMeta"] }),
      async () => { await page.locator(".machine-menu__row").nth(1).hover(); await page.locator(".machine-menu__tab").click(); },
    ]) {
      await switcher(page).click();
      const [tab] = await Promise.all([context.waitForEvent("page"), click()]);
      await tab.waitForURL(`**/?machine=${B}`);
      await tab.close();
      assert.equal(await page.getByLabel("任务说明").inputValue(), "写了一半");
      assert.equal(await page.locator(".machine-menu").count(), 0, "点完菜单收起");
    }

    await switcher(page).click();
    await page.locator(".machine-menu a").first().click();
    await page.waitForURL(`**/?machine=${B}`);
    assert.equal(await page.title(), "到了", "整页载入那一台");
    await visit(`?machine=${B}`);
    assert.equal(await page.getByLabel("任务说明").inputValue(), "", "一台的草稿不摆到另一台上");
    await visit(`?machine=${A}`);
    assert.equal(await page.getByLabel("任务说明").inputValue(), "写了一半", "回到这一台，草稿还在");

    // 离开会丢东西：先问。取消留着；新标签页打开这一页不动；直接过去就过去。
    await page.getByLabel("有附件在传").check();
    const go = async () => { await switcher(page).click(); await page.locator(".machine-menu a").first().click(); await page.getByRole("dialog").waitFor(); };
    await go();
    assert.match(await page.getByRole("dialog").innerText(), /打开「家里 PC」[\s\S]*正在上传的附件/);
    await page.getByRole("button", { name: "取消" }).click();
    assert.equal(await page.getByRole("dialog").count(), 0);
    await go();
    const [tab] = await Promise.all([context.waitForEvent("page"), page.getByRole("button", { name: "在新标签页打开" }).click()]);
    await tab.waitForURL(`**/?machine=${B}`);
    assert.ok(at(page).startsWith(FIXTURE));
    await go();
    await page.getByRole("button", { name: "不留了，直接过去" }).click();
    await page.waitForURL(`**/?machine=${B}`);
    assert.deepEqual(errors, []);
    await context.close();
  }

  // ── 浏览器不让网站存东西：草稿存不下，先问 ────────────────────────────────────────
  {
    const { page, context } = await open([machine(A, "公司 Mac"), machine(B, "家里 PC")], { noStorage: true });
    const go = async () => { await switcher(page).click(); await page.locator(".machine-menu a").first().click(); };
    await switcher(page).waitFor();
    await page.getByLabel("任务说明").fill("写了一半");
    await go();
    assert.match(await page.getByRole("dialog").innerText(), /没发出去的草稿/);
    await page.getByRole("button", { name: "取消" }).click();
    assert.equal(await page.getByLabel("任务说明").inputValue(), "写了一半");
    await page.getByLabel("任务说明").fill("");
    await go();
    await page.waitForURL(`**/?machine=${B}`);
    await context.close();
  }

  // ── 两台重名：编号露出来 ───────────────────────────────────────────────────────
  {
    const { page, context } = await open([machine(A, "MacBook"), machine(B, "MacBook"), machine(C, "家里 PC")]);
    await switcher(page).waitFor();
    assert.equal(await page.title(), `MacBook（${A}） · Navi`);
    assert.match(await switcher(page).innerText(), new RegExp(A));
    await switcher(page).click();
    assert.deepEqual(await rows(page), [`MacBook ${A}`, `MacBook ${B}`, "家里 PC"]);
    await context.close();
  }

  // ── 不在线、被解绑：说清是哪台、给得出去处 ─────────────────────────────────────────
  {
    const { hub, page, context } = await open([machine(A, "公司 Mac"), machine(B, "家里 PC", { online: false })]);
    await switcher(page).waitFor();
    await switcher(page).click();
    assert.deepEqual(await rows(page), ["公司 Mac", "家里 PC 上次在线 3 小时前"], "离线的那台带上次在线");
    await page.keyboard.press("Escape");
    assert.equal(await notice(page).count(), 0, "别的电脑离线不打扰");

    hub.machines = [machine(A, "公司 Mac", { online: false }), machine(B, "家里 PC", { online: false })];
    await ask(page);
    await notice(page).waitFor();
    assert.match(await notice(page).innerText(), /^「公司 Mac」不在线，上次在线是 .*在那台电脑上打开 Navi/);
    assert.equal(await notice(page).getByRole("button").count(), 0, "全部离线：换过去也一样，不给");

    hub.machines = [machine(A, "公司 Mac", { online: false }), machine(B, "家里 PC"), machine(C, "实验室")];
    await ask(page);
    await notice(page).getByRole("button", { name: "换一台" }).click();
    assert.deepEqual(await rows(page), ["公司 Mac 上次在线 3 小时前", "家里 PC", "实验室"]);
    await page.keyboard.press("Escape");

    hub.machines = [machine(A, "公司 Mac", { online: false }), machine(B, "家里 PC")];
    await ask(page);
    await notice(page).getByRole("button", { name: "打开「家里 PC」" }).waitFor();

    hub.machines = [machine(B, "家里 PC")];
    await ask(page);
    await page.getByText("「公司 Mac」已经从你的账号解绑").waitFor();
    await waitUntil(async () => await switcher(page).count() === 0);
    await notice(page).getByRole("button", { name: "打开「家里 PC」" }).click();
    await page.waitForURL(`**/?machine=${B}`);
    await context.close();
  }
  {
    const { hub, page, context } = await open([machine(A, "公司 Mac")]);
    await waitUntil(() => hub.reads > 0);
    hub.machines = [];
    await ask(page);
    await page.getByText("「公司 Mac」已经从你的账号解绑").waitFor();
    await notice(page).getByRole("button", { name: "去绑一台" }).click();
    await page.waitForURL("**/hub");
    await context.close();
  }

  // ── 「绑定本机」卡 ─────────────────────────────────────────────────────────────
  {
    const { hub, page, context } = await open([machine(A, "公司 Mac"), machine(B, "家里 PC", { online: false })], { query: `?card&machine=${A}` });
    const card = page.locator(".settings-card");
    await card.getByText("家里 PC").waitFor();
    assert.match(await card.innerText(), /公司 Mac\s*在线 · 0\.6\.0\s*正在看\s*解绑\s*家里 PC\s*上次在线 3 小时前 · 0\.6\.0\s*打开\s*解绑/);
    await page.getByRole("button", { name: "获取绑定码" }).click();
    await page.getByText("ABCD-2345").waitFor();
    // 别处刚绑好一台，名单里多出来了：这个码没人用过，留着接着等。
    hub.machines = [...hub.machines, machine(D, "别处绑的")];
    await ask(page);
    await card.getByText("别处绑的").waitFor();
    await page.waitForTimeout(3_500);
    assert.equal(await page.getByText("ABCD-2345").count(), 1, "码还在");
    assert.deepEqual(await page.evaluate(() => window.__notes), []);
    hub.machines = [...hub.machines.filter((one) => one.id !== D), machine(C, "实验室")];
    hub.code = { state: "bound", machine: machine(C, "实验室") };
    await waitUntil(async () => (await page.evaluate(() => window.__notes)).length > 0);
    assert.deepEqual(await page.evaluate(() => window.__notes), ["已绑定「实验室」"]);
    await card.getByText("实验室").waitFor();
    assert.equal(await page.getByText("ABCD-2345").count(), 0, "绑成就收码");
    await page.getByRole("button", { name: "解绑「家里 PC」" }).click();
    const dialog = page.getByRole("dialog");
    assert.match(await dialog.innerText(), /解绑「家里 PC」/);
    await dialog.getByRole("button", { name: "解绑", exact: true }).click();
    await waitUntil(async () => await card.getByText("家里 PC").count() === 0);
    assert.deepEqual(hub.machines.map((one) => one.id), [A, C]);
    await page.waitForTimeout(1_000);
    assert.ok(at(page).startsWith(FIXTURE), "绑别的、解别的都留在这一页");
    await page.getByRole("button", { name: "解绑「公司 Mac」" }).click();
    await dialog.getByRole("button", { name: "解绑", exact: true }).click();
    await waitUntil(async () => await card.getByText("公司 Mac").count() === 0);
    await page.waitForTimeout(1_000);
    assert.ok(at(page).startsWith(FIXTURE), "解的是正看着的这台也不带走页面");
    await notice(page).getByText("「公司 Mac」已经从你的账号解绑").waitFor();
    await notice(page).getByRole("button", { name: "打开「实验室」" }).waitFor();

    hub.code = { state: "waiting" };
    await page.getByRole("button", { name: "获取绑定码" }).click();
    await page.getByText("ABCD-2345").waitFor();
    hub.code = { state: "void" };
    await waitUntil(async () => await page.getByText("ABCD-2345").count() === 0);
    assert.equal((await page.evaluate(() => window.__notes)).at(-1), "这个绑定码作废了，要绑再拿一个");
    await context.close();
  }
  // ── 改名 ─────────────────────────────────────────────────────────────────────
  {
    const { hub, page, context } = await open([machine(A, "192.168.1.99"), machine(B, "家里 PC"), machine(C, "老 Hub 上的", { reportedName: undefined })], { query: `?card&machine=${A}` });
    const named = (name) => page.getByRole("button", { name: `给「${name}」改名` });
    const field = page.locator(".hub-machine-name-input");
    await named("192.168.1.99").waitFor();
    assert.equal(await named("老 Hub 上的").count(), 0, "Hub 不会改名就不给入口");
    const height = (name) => page.locator(".settings-row", { hasText: name }).first().evaluate((node) => node.getBoundingClientRect().height);
    const before = await height("在线 · 0.6.0");
    await named("192.168.1.99").click();
    assert.equal(await field.evaluate((node) => node === document.activeElement && node.selectionEnd - node.selectionStart), "192.168.1.99".length, "一点开就整个选中");
    assert.equal(await height("在线 · 0.6.0"), before, "改的时候这一行不跳");
    await page.keyboard.type("书房的 MacBook");
    // 输入法选词的那一下回车不算存。
    await field.evaluate((node) => node.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true })));
    await settlePage(page);
    assert.deepEqual(hub.renames, []);
    await page.keyboard.press("Enter");
    await named("书房的 MacBook").waitFor();
    assert.equal(await page.title(), "书房的 MacBook · Navi", "标签页标题跟着换");
    assert.ok(await named("书房的 MacBook").evaluate((node) => node === document.activeElement), "焦点回到名字上");

    await named("书房的 MacBook").click();
    await page.keyboard.type("不要了");
    await page.keyboard.press("Escape");
    await named("书房的 MacBook").click();
    await page.keyboard.press("Enter");
    await named("书房的 MacBook").waitFor();
    assert.deepEqual(hub.renames, ["书房的 MacBook"], "Esc、没改都不存");

    hub.refuse = true;
    await named("家里 PC").click();
    await page.keyboard.type("客厅 PC");
    await page.getByLabel("任务说明").click();
    await waitUntil(async () => (await page.evaluate(() => window.__notes)).includes("Hub 忙"));
    assert.equal(await field.inputValue(), "客厅 PC", "没存成，写的字还在");
    hub.refuse = false;
    await field.press("Enter");
    await named("客厅 PC").waitFor();
    await named("客厅 PC").click();
    await field.fill("");
    await page.getByLabel("任务说明").click();
    await named("家里 PC").waitFor();
    assert.deepEqual(hub.renames, ["书房的 MacBook", "客厅 PC", "客厅 PC", ""], "清空、点别处：用回电脑自己的名字，一次一条");
    await context.close();
  }
  {
    const { hub, page, context } = await open([], { query: "?card" });
    await page.getByText("还没绑定本机").waitFor();
    await page.getByRole("button", { name: "获取绑定码" }).click();
    await page.getByText("ABCD-2345").waitFor();
    await page.getByLabel("有附件在传").check();
    hub.machines = [machine(A, "公司 Mac")];
    hub.code = { state: "bound", machine: hub.machines[0] };
    await page.getByRole("dialog").waitFor();
    assert.match(await page.getByRole("dialog").innerText(), /打开「公司 Mac」[\s\S]*正在上传的附件/, "自动打开也先问");
    assert.ok(at(page).startsWith(FIXTURE));
    await page.getByRole("button", { name: "不留了，直接过去" }).click();
    await page.waitForURL(`**/?machine=${A}`);
    await context.close();
  }
  {
    const { hub, page, context } = await open([], { query: "?card" });
    await page.getByRole("button", { name: "获取绑定码" }).click();
    await page.getByText("ABCD-2345").waitFor();
    hub.machines = [machine(A, "公司 Mac")];
    hub.code = { state: "bound", machine: hub.machines[0] };
    await page.waitForURL(`**/?machine=${A}`, { timeout: 15_000 });
    await context.close();
  }

  {
    // 绑成的那台转眼被解绑、换绑了另一台：名单里剩的不是它，不去开一台已经不在名下的。
    const { hub, page, context } = await open([], { query: "?card" });
    await page.getByRole("button", { name: "获取绑定码" }).click();
    await page.getByText("ABCD-2345").waitFor();
    hub.machines = [machine(B, "家里 PC")];
    hub.code = { state: "bound", machine: machine(A, "公司 Mac") };
    await waitUntil(async () => (await page.evaluate(() => window.__notes)).length > 0);
    assert.deepEqual(await page.evaluate(() => window.__notes), ["已绑定「公司 Mac」"]);
    await page.waitForTimeout(1_000);
    assert.ok(at(page).startsWith(FIXTURE));
    await context.close();
  }

  // ── 手机宽度 ─────────────────────────────────────────────────────────────────
  {
    const long = "研发二部靠窗那台一直开着的 MacBook Pro";
    const { hub, page, context } = await open([machine(A, long), machine(B, long)], { viewport: { width: 390, height: 780 } });
    await switcher(page).waitFor();
    const inside = async (selector) => {
      const box = await page.locator(selector).boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= 390, `${selector} 超出屏宽：${JSON.stringify(box)}`);
    };
    await inside(".status-bar__conn");
    await switcher(page).click();
    await inside(".machine-menu");
    await page.keyboard.press("Escape");
    hub.machines = [machine(A, long, { online: false }), machine(B, long)];
    await ask(page);
    await notice(page).waitFor();
    await inside(".hub-notice");
    await inside(".hub-notice button");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 390));
    await context.close();
  }
  console.log("✓ hub-machines-dom：切换入口、标题、草稿跨页、离开前先问、不在线和被解绑的去处、绑定卡逐台、改名、重名带编号、手机宽度");
} finally {
  await browser?.close();
  await web.close();
}
