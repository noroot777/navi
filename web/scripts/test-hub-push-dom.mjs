// 管理员在 `/hub` 配手机通知（docs/hub.md 17.2），真浏览器、真组件，Hub 的接口打桩：
//   · 只有管理员看得到；没配时只有一个「配置」，配置项和那句「会经过 Hub 和苹果的服务器」点开才出；
//   · 选了 AuthKey_XXXXXXXXXX.p8 自动带出 Key ID，名字不是这种的不乱填；直达链接；Hub 拒收的原因就地写出来、填的还在；
//   · 配好后只显示两个编号；自己的手机逐部发测试，成没成、为什么写在那一行；登记失效的不再给按钮；苹果拒了密钥有红字；
//   · 换着选文件，存的是看得见的那个；读得慢的旧答复盖不掉刚删、刚存的；
//   · 只改编号可以不带文件；删除先确认；读不出来能重试；手机宽度不横向溢出。
//
// 跑法：npm -w web run test:hub-push-dom
import assert from "node:assert/strict";
import { launchChrome, startWebServer } from "./dom-stage.mjs";
import { settlePage, waitUntil } from "./wait-until.mjs";

const web = await startWebServer();
const NONE = { configured: false, keyId: null, teamId: null, updatedAt: null, problem: null };
const SET = { configured: true, keyId: "ABCDE12345", teamId: "TEAM678901", updatedAt: "2026-12-31T00:00:00Z", problem: null };
const phone = (id, name, environment = "production") => ({ id, name, environment, registeredAt: "2026-12-31T00:00:00Z" });
const P8 = "-----BEGIN PRIVATE KEY-----\nfake\n-----END PRIVATE KEY-----\n";

let browser;
try {
  browser = await launchChrome();

  const open = async (key, devices = [], { role = "admin" } = {}) => {
    const hub = { key, devices, down: false, slow: null, reads: 0, saved: [], onSave: () => [200, (hub.key = SET)], tests: {} };
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const errors = [];
    context.on("weberror", (error) => errors.push(error.error().message));
    await context.route("**/api/**", async (route) => {
      const { pathname } = new URL(route.request().url());
      const method = route.request().method();
      const json = (status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
      if (pathname === "/api/auth/state") {
        return json(200, {
          mode: "multi", workplace: "local", needsSetup: false, needsAccessKey: false, needsOnboarding: false, localOnly: false, desktopApp: false, rootDir: null, homeDir: null,
          user: { id: "u1", name: "张三", role, gitName: "", gitEmail: "", dirName: "zhangsan" },
          hub: { bound: false, pick: "unbound", machine: null, online: false, version: null, webHash: null, lastSeen: null, transport: null, since: null, webOnHub: true, hubVersion: "0.5.0" },
        });
      }
      if (pathname === "/api/hub/machines") return json(200, []);
      if (pathname === "/api/hub/program") return json(200, { version: "0.5.0", latest: "0.5.0", checkError: null, blocked: null, canUpdate: false, update: null, failure: null });
      if (pathname.startsWith("/api/hub/push")) hub.reads += 1;
      // 答的是问的那一刻的样子，只是到得晚。
      if (hub.slow && pathname === "/api/hub/push/key" && method === "GET") {
        const [then, failed] = [hub.key, hub.down];
        await new Promise((resolve) => hub.slow.push(resolve));
        return failed ? json(502, { error: "Hub 出错了" }) : json(200, then);
      }
      if (hub.down) return json(502, { error: "Hub 出错了" });
      if (pathname === "/api/hub/push") return json(200, { ready: hub.key.configured, reason: null, devices: hub.devices });
      if (pathname === "/api/hub/push/key" && method === "PUT") {
        hub.saved.push(route.request().postDataJSON());
        return json(...hub.onSave());
      }
      if (pathname === "/api/hub/push/key" && method === "DELETE") hub.key = NONE;
      if (pathname === "/api/hub/push/key") return json(200, hub.key);
      const tested = /^\/api\/hub\/push\/devices\/(\w+)\/test$/.exec(pathname)?.[1];
      if (tested) return json(200, hub.tests[tested]());
      return json(404, { error: "没有打桩" });
    });
    const page = await context.newPage();
    await page.goto(`${web.origin}/scripts/fixtures/hub-program.html`);
    await page.getByText("绑定本机", { exact: true }).waitFor();
    if (role === "admin") await card(page).waitFor();
    await settlePage(page);
    return { hub, page, context, errors };
  };
  const card = (page) => page.locator(".settings-section", { has: page.getByRole("heading", { name: "手机通知" }) });
  const dialog = (page) => page.getByRole("dialog", { name: "苹果推送密钥" });
  const says = (page, text) => waitUntil(async () => (await card(page).innerText()).includes(text), { message: text })
    .catch(async () => assert.fail(`没有说「${text}」，现在是：${await card(page).innerText()}`));
  const row = (page, name) => card(page).locator(".settings-row", { hasText: name });
  const shot = async (page, name) => { if (process.env.NAVI_SHOTS) await page.screenshot({ path: `${process.env.NAVI_SHOTS}/${name}.png` }); };

  // ── 普通成员：没有这张卡，也不去问 ───────────────────────────────────────────────
  {
    const { hub, page, context } = await open(NONE, [], { role: "member" });
    assert.equal(await card(page).count(), 0);
    assert.equal(hub.reads, 0);
    await context.close();
  }

  // ── 没配 → 配好 ─────────────────────────────────────────────────────────────
  {
    const { hub, page, context, errors } = await open(NONE);
    assert.deepEqual(await card(page).getByRole("button").allInnerTexts(), ["配置"], "没配时只有一个入口");
    assert.ok(!(await page.innerText("body")).includes("苹果的服务器"));
    await shot(page, "push-1-empty");
    await card(page).getByRole("button", { name: "配置" }).click();
    await dialog(page).waitFor();
    assert.ok((await dialog(page).innerText()).includes("通知的标题和正文会经过 Hub 和苹果的服务器。"));
    assert.equal(await dialog(page).getByRole("link").getAttribute("href"), "https://developer.apple.com/account/resources/authkeys/list");
    await shot(page, "push-2-form");
    const save = dialog(page).getByRole("button", { name: "保存" });
    const pick = (name) => dialog(page).locator("input[type=file]").setInputFiles({ name, mimeType: "application/octet-stream", buffer: Buffer.from(P8) });
    await dialog(page).getByLabel("Team ID").fill("team678901");
    assert.equal(await dialog(page).getByLabel("Team ID").inputValue(), "TEAM678901");
    assert.ok(await save.isDisabled(), "没选文件存不了");
    await pick("我的密钥.p8");
    await dialog(page).getByText("我的密钥.p8").waitFor();
    assert.equal(await dialog(page).getByLabel("Key ID").inputValue(), "", "文件名里没有就不填");
    await pick("AuthKey_ABCDE12345 (1).p8");
    await waitUntil(async () => await dialog(page).getByLabel("Key ID").inputValue() === "ABCDE12345", { message: "带出 Key ID" });
    await shot(page, "push-3-filled");
    hub.onSave = () => [400, { error: "这个文件不是苹果的推送密钥" }];
    await save.click();
    await dialog(page).getByRole("alert").waitFor();
    assert.equal(await dialog(page).getByLabel("Key ID").inputValue(), "ABCDE12345", "被拒了填的还在");
    hub.onSave = () => [200, (hub.key = SET)];
    await save.click();
    await dialog(page).waitFor({ state: "detached" });
    assert.deepEqual(hub.saved.at(-1), { keyId: "ABCDE12345", teamId: "TEAM678901", p8: P8 });
    await says(page, "ABCDE12345");
    await says(page, "在 iPhone 上打开通知");
    // 去手机上打开了通知，切回来就有。
    hub.devices = [phone("d1", "李四的 iPhone")];
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await says(page, "李四的 iPhone");
    assert.deepEqual(errors, []);
    await context.close();
  }

  // ── 发测试 ─────────────────────────────────────────────────────────────────
  {
    const { hub, page, context, errors } = await open(SET, [phone("d1", "李四的 iPhone"), phone("d2", "李四的 iPhone", "development"), phone("d3", "旧手机")]);
    await says(page, "开发版");
    hub.tests.d1 = () => ({ ok: true });
    await row(page, "李四的 iPhone").first().getByRole("button", { name: "发测试" }).click();
    await says(page, "苹果收下了");
    hub.tests.d3 = () => { hub.devices = hub.devices.slice(0, 2); return { ok: false, error: "这部手机的登记已经失效：在手机上重新打开通知", removed: true }; };
    await row(page, "旧手机").getByRole("button").click();
    await says(page, "登记已经失效");
    assert.equal(await row(page, "旧手机").getByRole("button").count(), 0);
    const problem = "苹果不认这把密钥：Key ID、Team ID 和密钥文件对不上";
    hub.tests.d2 = () => { hub.key = { ...SET, problem }; return { ok: false, error: problem, removed: false }; };
    await row(page, "开发版").getByRole("button").click();
    await waitUntil(async () => (await row(page, "苹果推送密钥").innerText()).includes(problem), { message: "密钥那一行写明" });
    assert.ok((await row(page, "开发版").innerText()).includes("没发出去"), "同一句不写两遍");
    await shot(page, "push-4-phones");
    await page.setViewportSize({ width: 390, height: 844 });
    await settlePage(page);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "手机宽度不溢出");
    await shot(page, "push-5-narrow");
    await page.setViewportSize({ width: 1280, height: 800 });

    // 只改编号，不带文件。
    await card(page).getByRole("button", { name: "更换" }).click();
    await dialog(page).getByLabel("Team ID").fill("TEAM000000");
    await dialog(page).getByRole("button", { name: "保存" }).click();
    await dialog(page).waitFor({ state: "detached" });
    assert.deepEqual(hub.saved.at(-1), { keyId: "ABCDE12345", teamId: "TEAM000000" });
    await card(page).getByRole("button", { name: "删除" }).click();
    await page.getByRole("dialog", { name: "删除推送密钥" }).getByRole("button", { name: "删除", exact: true }).click();
    await waitUntil(async () => (await card(page).getByRole("button").allInnerTexts()).join() === "配置", { message: "回到没配" });
    assert.deepEqual(errors, []);
    await context.close();
  }

  // ── 先后不按顺序 ───────────────────────────────────────────────────────────
  {
    const { hub, page, context, errors } = await open(SET);
    /** 切回来重读，那一句先不答；做完 `act` 才让它到。 */
    const late = async (act) => {
      const held = (hub.slow = []);
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await waitUntil(() => held.length === 1, { message: "在读" });
      hub.slow = null;
      hub.down = false;
      await act();
      held[0]();
      await page.waitForTimeout(300);
    };
    await late(async () => {
      await card(page).getByRole("button", { name: "删除" }).click();
      await page.getByRole("dialog", { name: "删除推送密钥" }).getByRole("button", { name: "删除", exact: true }).click();
      await waitUntil(async () => (await card(page).getByRole("button").allInnerTexts()).join() === "配置", { message: "删掉了" });
    });
    assert.deepEqual(await card(page).getByRole("button").allInnerTexts(), ["配置"], "删之前读的不能又把密钥显示回来");

    // 先选的那个读得慢。
    await page.evaluate(() => {
      const text = File.prototype.text;
      File.prototype.text = async function () {
        if (this.name.includes("SLOW")) await new Promise((resolve) => setTimeout(resolve, 400));
        return text.call(this);
      };
    });
    hub.down = true;
    await late(async () => {
      await card(page).getByRole("button", { name: "配置" }).click();
      const pick = (name, content) => dialog(page).locator("input[type=file]").setInputFiles({ name, mimeType: "application/octet-stream", buffer: Buffer.from(content) });
      await pick("AuthKey_SLOW567890.p8", "先选的");
      await pick("AuthKey_ABCDE12345.p8", P8);
      await page.waitForTimeout(600);
      await dialog(page).getByText("AuthKey_ABCDE12345.p8").waitFor();
      assert.equal(await dialog(page).getByLabel("Key ID").inputValue(), "ABCDE12345");
      await dialog(page).getByLabel("Team ID").fill("TEAM678901");
      await dialog(page).getByRole("button", { name: "保存" }).click();
      await dialog(page).waitFor({ state: "detached" });
      await says(page, "ABCDE12345");
    });
    assert.equal(hub.saved.at(-1).p8, P8, "存的是后选的");
    assert.ok(!(await card(page).innerText()).includes("Hub 出错了"), "存之前没读到的，不盖掉刚存好的");
    assert.deepEqual(errors, []);
    await context.close();
  }

  // ── 读不出来 ───────────────────────────────────────────────────────────────
  {
    const { hub, page, context } = await open(SET);
    hub.down = true;
    await page.reload();
    await says(page, "Hub 出错了");
    hub.down = false;
    await card(page).getByRole("button", { name: "重试" }).click();
    await says(page, "ABCDE12345");
    // 已经读出来过、切回来时没读到：看得到的留着，说一声，也能重试。
    hub.down = true;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await says(page, "Hub 出错了");
    await says(page, "ABCDE12345");
    hub.down = false;
    await card(page).getByRole("button", { name: "重试" }).click();
    await waitUntil(async () => !(await card(page).innerText()).includes("Hub 出错了"), { message: "读到了就不说了" });
    await context.close();
  }
  console.log("test:hub-push-dom 通过");
} finally {
  await browser?.close();
  await web.close();
}
