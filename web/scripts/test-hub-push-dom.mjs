// 管理员在 `/hub` 配手机通知（docs/hub.md 17.2），真浏览器、真组件，Hub 的接口打桩：
//   · 只有管理员看得到；缺省经推送中转发：不出现「没配密钥」，能关、能换地址，连不上写明原因；自己的密钥收在「更多」里；
//   · 配了密钥的多一个「替别的 Hub 转发」，缺省关，打开前说清是对外的服务；看得到总量和没发成的原因，能停用某一台；
//   · 老 Hub（没有中转的接口）照旧只认密钥：没配时只有一个「配置」；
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
const phone = (id, name, environment = "production", current = true) => ({ id, name, environment, registeredAt: "2026-12-31T00:00:00Z", current });
const RELAY = { url: "https://push.example.com", isDefault: true, enabled: true, problem: null, serving: { on: false, url: "https://push.mine.example", sent: 0, failed: 0 } };
const P8 = "-----BEGIN PRIVATE KEY-----\nfake\n-----END PRIVATE KEY-----\n";

let browser;
try {
  browser = await launchChrome();

  /** `relay` 不给：老 Hub，没有那几条接口。 */
  const open = async (key, devices = [], { role = "admin", relay = null } = {}) => {
    const hub = { key, relay, patches: [], usage: null, onPatch: null, devices, down: false, slow: null, reads: 0, saved: [], onSave: () => [200, (hub.key = SET)], tests: {} };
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
      if (hub.relay && pathname === "/api/hub/push/relay") {
        if (method === "PATCH") {
          const patch = route.request().postDataJSON();
          hub.patches.push(patch);
          if (patch.url === "http://x") return json(400, { error: "中转的地址要以 https:// 开头" });
          hub.relay = { ...hub.relay, ...patch, ...(patch.url === undefined ? {} : { isDefault: !patch.url, url: patch.url || RELAY.url }) };
        }
        return json(200, hub.relay);
      }
      if (hub.relay && pathname === "/api/hub/push/relay/serving") {
        hub.relay = { ...hub.relay, serving: { ...hub.relay.serving, on: route.request().postDataJSON().on } };
        return json(200, hub.relay);
      }
      if (hub.relay && pathname === "/api/hub/push/relay/usage") return json(200, hub.usage);
      const banning = /^\/api\/hub\/push\/relay\/hubs\/(\w+)$/.exec(pathname)?.[1];
      if (hub.relay && banning) {
        const { banned } = route.request().postDataJSON();
        hub.usage = { ...hub.usage, hubs: hub.usage.hubs.map((one) => one.fingerprint === banning ? { ...one, banned } : one) };
        return json(200, hub.usage);
      }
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

  // ── 缺省：经中转发 ─────────────────────────────────────────────────────────────
  {
    const { hub, page, context, errors } = await open(NONE, [phone("d1", "李四的 iPhone"), phone("d2", "旧手机", "production", false)], { relay: RELAY });
    const text = await card(page).innerText();
    assert.ok(text.includes("push.example.com") && !text.includes("密钥"), `不让人以为要配密钥：${text}`);
    assert.ok((await row(page, "旧手机").innerText()).includes("打开一次 Navi"));
    assert.ok(!(await row(page, "李四的 iPhone").innerText()).includes("打开一次 Navi"));
    await shot(page, "relay-1-default");
    const problem = "暂时连不上推送中转（ECONNREFUSED）";
    hub.tests.d1 = () => { hub.relay = { ...hub.relay, problem }; return { ok: false, error: problem, removed: false }; };
    await row(page, "李四的 iPhone").getByRole("button").click();
    await waitUntil(async () => (await row(page, "经推送中转发").innerText()).includes(problem), { message: "中转那一行写明" });
    assert.ok((await row(page, "李四的 iPhone").innerText()).includes("没发出去"), "同一句不写两遍");
    await shot(page, "relay-2-problem");
    hub.relay = { ...hub.relay, problem: null };
    // 换地址。
    const menu = async (item) => {
      await card(page).getByRole("button", { name: "更多" }).click();
      await page.getByRole("menuitem", { name: item }).click();
    };
    const address = page.getByRole("dialog", { name: "推送中转" });
    await menu("更换中转地址");
    assert.ok(await address.getByRole("button", { name: "保存" }).isDisabled(), "本来就是缺省的，空着没什么可存");
    await address.getByLabel("地址").fill("http://x");
    await address.getByRole("button", { name: "保存" }).click();
    await address.getByRole("alert").waitFor();
    await shot(page, "relay-3-address");
    await address.getByLabel("地址").fill("https://push.other.example");
    await address.getByRole("button", { name: "保存" }).click();
    await address.waitFor({ state: "detached" });
    await says(page, "push.other.example");
    await menu("更换中转地址");
    await address.getByLabel("地址").fill("");
    await address.getByRole("button", { name: "保存" }).click();
    await says(page, "push.example.com");
    assert.deepEqual(hub.patches.at(-1), { url: "" });
    // 关掉、打开。
    const toggle = page.getByRole("switch", { name: "经推送中转发" });
    await toggle.click();
    await waitUntil(async () => await card(page).getByRole("button", { name: "发测试" }).count() === 0, { message: "关掉以后没有手机可发" });
    assert.equal(await toggle.getAttribute("aria-checked"), "false");
    await shot(page, "relay-4-off");
    await toggle.click();
    await says(page, "李四的 iPhone");
    // 自己的密钥。
    await menu("用自己的推送密钥");
    await dialog(page).waitFor();
    assert.ok((await dialog(page).innerText()).includes("自己编译的 Navi"));
    await dialog(page).getByRole("button", { name: "取消" }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    await settlePage(page);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "手机宽度不溢出");
    await shot(page, "relay-5-narrow");
    assert.deepEqual(errors, []);
    await context.close();
  }

  // ── 替别的 Hub 转发 ─────────────────────────────────────────────────────────
  {
    const { hub, page, context, errors } = await open(SET, [phone("d1", "李四的 iPhone")], { relay: RELAY });
    const toggle = page.getByRole("switch", { name: "替别的 Hub 转发手机通知" });
    assert.equal(await toggle.getAttribute("aria-checked"), "false", "缺省关");
    assert.ok(!(await card(page).innerText()).includes("经推送中转发"), "配了自己的密钥就不说中转");
    await shot(page, "relay-6-own");
    await toggle.click();
    const asking = page.getByRole("dialog", { name: "替别的 Hub 转发手机通知" });
    await asking.waitFor();
    assert.ok((await asking.innerText()).includes("对外的服务") && (await asking.innerText()).includes("push.mine.example"));
    await shot(page, "relay-7-ask");
    await asking.getByRole("button", { name: "取消" }).click();
    assert.equal(hub.relay.serving.on, false, "没确认就没打开");
    await toggle.click();
    hub.relay = { ...hub.relay, serving: { ...hub.relay.serving, sent: 128, failed: 6 } };
    await asking.getByRole("button", { name: "打开", exact: true }).click();
    await asking.waitFor({ state: "detached" });
    await says(page, "最近 7 天 128 条，没发成 6 条");
    hub.usage = {
      reasons: [{ code: "gone", count: 4 }, { code: "limited", count: 2 }],
      hubs: [{ fingerprint: "a1b2c3d4e5".padEnd(64, "0"), phones: 3, sent: 120, failed: 2, banned: false }, { fingerprint: "ff".padEnd(64, "1"), phones: 1, sent: 8, failed: 4, banned: false }],
    };
    await card(page).getByRole("button", { name: "查看" }).click();
    await says(page, "手机的登记失效 4，超出限额 2");
    await row(page, "A1B2-C3D4").getByRole("button", { name: "停用" }).click();
    await row(page, "A1B2-C3D4").getByRole("button", { name: "恢复" }).waitFor();
    assert.equal(hub.usage.hubs[0].banned, true);
    await shot(page, "relay-8-usage");
    await card(page).getByRole("button", { name: "删除" }).click();
    const removing = page.getByRole("dialog", { name: "删除推送密钥" });
    assert.ok(/以后经推送中转发.*转发也会关掉/.test(await removing.innerText()));
    await removing.getByRole("button", { name: "取消" }).click();
    await toggle.click();
    await waitUntil(() => !hub.relay.serving.on, { message: "关掉不用确认" });
    assert.deepEqual(errors, []);
    await context.close();
  }

  // ── 老 Hub：没配 → 配好 ─────────────────────────────────────────────────────────────
  {
    const { hub, page, context, errors } = await open(NONE);
    assert.deepEqual(await card(page).getByRole("button").allInnerTexts(), ["配置"], "没配时只有一个入口");
    await shot(page, "push-1-empty");
    await card(page).getByRole("button", { name: "配置" }).click();
    await dialog(page).waitFor();
    assert.ok((await dialog(page).innerText()).includes("自己编译的 Navi"));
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
