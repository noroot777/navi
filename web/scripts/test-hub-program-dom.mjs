// 管理员在 `/hub` 更新 Hub 程序（docs/hub.md 10.6），真浏览器、真组件，Hub 的接口打桩：
//   · 只有管理员看得到；有新版本才有「更新」，点了先确认；
//   · 下载进度、安装、重启一步步说；重启那几秒问不到不算出错；换成新版本了整页重新载入，网络慢到一次应答要十几秒也认；
//   · 没换成的说原因，还能再点，刚退回来还没查过时不说成已是最新；查不到最新版能重试；这台不支持时说为什么、不给按钮；
//   · 别人先点了：说一声，跟着显示进度；手机宽度不横向溢出。
//
// 跑法：npm -w web run test:hub-program-dom
import assert from "node:assert/strict";
import { launchChrome, startWebServer } from "./dom-stage.mjs";
import { settlePage, waitUntil } from "./wait-until.mjs";

const web = await startWebServer();
const base = { version: "0.5.0", latest: "0.5.1", checkError: null, blocked: null, canUpdate: true, update: null, failure: null };
const step = (phase, received = 0, total = 0) => ({ ...base, update: { version: "0.5.1", phase, received, total } });

let browser;
try {
  browser = await launchChrome();

  const open = async (program, { role = "admin", viewport = { width: 1280, height: 800 } } = {}) => {
    const hub = { program, down: false, slowMs: 0, cold: false, reads: 0, polls: 0, presses: [], onPress: () => [202, (hub.program = step("downloading"))] };
    const context = await browser.newContext({ viewport });
    const errors = [];
    context.on("weberror", (error) => errors.push(error.error().message));
    await context.route("**/api/**", async (route) => {
      const { pathname, searchParams } = new URL(route.request().url());
      const json = (status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
      if (pathname === "/api/auth/state") {
        return json(200, {
          mode: "multi", workplace: "local", needsSetup: false, needsAccessKey: false, needsOnboarding: false, localOnly: false, desktopApp: false, rootDir: null, homeDir: null,
          user: { id: "u1", name: "张三", role, gitName: "", gitEmail: "", dirName: "zhangsan" },
          hub: { bound: false, pick: "unbound", machine: null, online: false, version: null, webHash: null, lastSeen: null, transport: null, since: null, webOnHub: true, hubVersion: "0.5.0" },
        });
      }
      if (pathname === "/api/hub/machines") return json(200, []);
      if (pathname === "/api/hub/program") {
        hub.reads += 1;
        if (searchParams.get("check") === "0") hub.polls += 1;
        if (hub.slowMs) await new Promise((resolve) => setTimeout(resolve, hub.slowMs));
        if (hub.down) return route.fulfill({ status: 502, contentType: "text/html", body: "<h1>502 Bad Gateway</h1>" });
        // 刚重启的 Hub 还没查过最新是哪一版，盯进度的那种问法也不让它去查。
        return json(200, hub.cold && searchParams.get("check") === "0" ? { ...hub.program, latest: null, canUpdate: false } : hub.program);
      }
      if (pathname === "/api/hub/program/update") {
        hub.presses.push(route.request().postDataJSON());
        return json(...hub.onPress());
      }
      return json(404, { error: "没有打桩" });
    });
    const page = await context.newPage();
    await page.goto(`${web.origin}/scripts/fixtures/hub-program.html`);
    await page.getByText("绑定本机", { exact: true }).waitFor();
    await settlePage(page);
    return { hub, page, context, errors };
  };
  const card = (page) => page.locator(".settings-section", { has: page.getByRole("heading", { name: "Hub 程序" }) });
  const says = async (page, text) => {
    await waitUntil(async () => (await card(page).innerText()).includes(text), { message: text }).catch(async () => assert.fail(`没有说「${text}」，现在是：${await card(page).innerText()}`));
  };
  const shot = async (page, name) => { if (process.env.NAVI_SHOTS) await page.screenshot({ path: `${process.env.NAVI_SHOTS}/${name}.png` }); };

  // ── 普通成员：没有这张卡，也不去问 ───────────────────────────────────────────────
  {
    const { hub, page, context } = await open(base, { role: "member" });
    assert.equal(await card(page).count(), 0);
    assert.equal(hub.reads, 0);
    await context.close();
  }

  // ── 一路更新成功 ─────────────────────────────────────────────────────────────
  {
    const { hub, page, context, errors } = await open(base);
    await says(page, "可以更新到 0.5.1");
    hub.firstReads = hub.reads;
    await shot(page, "available");
    const button = card(page).getByRole("button", { name: "更新", exact: true });
    await button.click();
    const dialog = page.getByRole("dialog");
    assert.match(await dialog.innerText(), /把 Hub 更新到 0\.5\.1/);
    await shot(page, "confirm");
    await dialog.getByRole("button", { name: "取消" }).click();
    assert.equal(hub.presses.length, 0, "取消就不更新");
    await button.click();
    await dialog.getByRole("button", { name: "更新", exact: true }).click();
    await says(page, "正在下载");
    assert.deepEqual(hub.presses, [{ version: "0.5.1" }]);
    assert.equal(await button.count(), 0, "更新中没有按钮");
    hub.program = step("downloading", 45, 100);
    await says(page, "正在下载 45%");
    await shot(page, "downloading");
    hub.program = step("installing", 100, 100);
    await says(page, "正在安装");
    assert.equal(hub.polls, hub.reads - hub.firstReads, "盯进度时不去查最新版");
    hub.down = true;
    await says(page, "正在重启");
    assert.equal(await card(page).locator(".hub-error").count(), 0, "重启时问不到不算出错");
    const loaded = page.waitForEvent("load");
    hub.program = { ...base, version: "0.5.1", canUpdate: false };
    hub.down = false;
    await loaded;
    await says(page, "已经是最新版");
    assert.equal(await card(page).getByRole("button").count(), 0);
    assert.deepEqual(errors, []);
    await context.close();
  }

  // ── 每次应答都要 12 秒：照样认出换成了 ───────────────────────────────────────────────
  {
    const { hub, page, context } = await open(step("restarting"));
    hub.slowMs = 12_000;
    hub.program = { ...base, version: "0.5.1", canUpdate: false };
    await page.waitForEvent("load", { timeout: 40_000 });
    await context.close();
  }

  // ── 没换成：说原因，不重新载入，还能再点。退回来的 Hub 还没查过最新版，不许说成「已经是最新版」 ────────────────────
  for (const checkError of [null, "连不上 github.com：超时"]) {
    const { hub, page, context } = await open(step("restarting"));
    await says(page, "正在重启");
    hub.down = true;
    const reads = hub.reads;
    await waitUntil(() => hub.reads > reads + 1);
    await card(page).evaluate((element) => {
      window.said = [];
      new MutationObserver(() => window.said.push(element.innerText)).observe(element, { childList: true, subtree: true, characterData: true });
    });
    hub.cold = true;
    const found = { ...base, failure: { version: "0.5.1", error: "0.5.1 没能起来，已经退回 0.5.0，数据也换回了更新前的", at: new Date().toISOString() } };
    hub.program = checkError ? { ...found, latest: null, canUpdate: false, checkError } : found;
    hub.down = false;
    await says(page, "上次没更新成：0.5.1 没能起来，已经退回 0.5.0");
    if (checkError) {
      await says(page, checkError);
      hub.program = found;
      await card(page).getByRole("button", { name: "重试" }).click();
    }
    await says(page, "可以更新到 0.5.1");
    await shot(page, "failed");
    assert.equal(await card(page).getByRole("button", { name: "更新", exact: true }).count(), 1);
    assert.deepEqual((await page.evaluate(() => window.said)).filter((text) => text.includes("已经是最新版")), []);
    await context.close();
  }

  // ── 查不到最新版、这台不支持 ─────────────────────────────────────────────────────
  {
    const { hub, page, context } = await open({ ...base, latest: null, canUpdate: false, checkError: "连不上 github.com：超时" });
    await says(page, "连不上 github.com：超时");
    hub.program = base;
    await card(page).getByRole("button", { name: "重试" }).click();
    await says(page, "可以更新到 0.5.1");
    await context.close();
  }
  {
    const { page, context } = await open({ ...base, version: "dev+abc", latest: null, canUpdate: false, blocked: "这台跑的是自己构建的版本，要在服务器上更新" });
    await says(page, "这台跑的是自己构建的版本");
    assert.equal(await card(page).getByRole("button").count(), 0);
    await context.close();
  }

  // ── 别人先点了；手机宽度 ───────────────────────────────────────────────────────
  {
    const { hub, page, context } = await open(base, { viewport: { width: 375, height: 760 } });
    hub.onPress = () => { hub.program = step("downloading", 1, 10); return [409, { error: "正在更新到 0.5.1" }]; };
    await card(page).getByRole("button", { name: "更新", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "更新", exact: true }).click();
    await says(page, "正在下载 10%");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "手机宽度不横向溢出");
    await shot(page, "phone");
    await context.close();
  }

  console.log("test-hub-program-dom: ok");
} finally {
  await browser?.close();
  await web.close();
}
