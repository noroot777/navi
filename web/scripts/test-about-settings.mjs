// 「设置 → 关于与更新」：版本、检查更新、差最后一步的更新都在应用里，不用去找托盘或应用菜单。
//   · 报了什么就画什么：开发构建没有更新按钮；老一点的壳不报的几样不留空行；
//   · 点的动作原样交给壳；正在查时按钮按不动；等着换的那一步出现和消失都跟着壳推的状态；
//   · 「桌面应用」里不再留第二份检查更新。
// 跑：npm -w web run test:about-settings
import assert from "node:assert/strict";
import { launchChrome, startWebServer } from "./dom-stage.mjs";

const web = await startWebServer();
let browser;
try {
  browser = await launchChrome();
  const page = await browser.newPage({ viewport: { width: 1000, height: 640 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${web.origin}/scripts/fixtures/settings-nav-reach.html`);
  const push = (patch) => page.evaluate((next) => window.__shell.push(next), patch);
  const main = page.locator(".settings-main");

  await page.getByRole("button", { name: "关于与更新" }).click();
  await main.getByText("0.0.0", { exact: true }).waitFor();
  await main.getByText("开发构建，不自动更新").waitFor();
  assert.equal(await main.getByRole("button").count(), 0);
  assert.equal(await main.locator(".settings-card").count(), 0, "壳没报的几样不留空卡");

  await push({ version: "0.4.3", updates: true, pendingUpdate: null, dataDir: "/Users/me/Library/Application Support/Navi", service: "http://127.0.0.1:4317" });
  await main.getByText("0.4.3", { exact: true }).waitFor();
  await main.getByText("/Users/me/Library/Application Support/Navi").waitFor();
  await main.getByRole("button", { name: "检查更新…" }).click();
  await push({ checking: true });
  assert.equal(await main.getByRole("button", { name: "正在检查…" }).isDisabled(), true);
  await push({ checking: false, pendingUpdate: "切换到新版服务…" });
  assert.equal(await main.getByRole("button", { name: "检查更新…" }).isDisabled(), false);
  await main.getByRole("button", { name: "切换到新版服务…" }).click();
  assert.deepEqual(await page.evaluate(() => window.__shell.actions), ["checkUpdates", "resumeUpdate"]);
  if (process.env.NAVI_SHOT) await page.screenshot({ path: process.env.NAVI_SHOT });
  await push({ pendingUpdate: null });
  await main.getByRole("button", { name: "切换到新版服务…" }).waitFor({ state: "detached" });

  await page.getByRole("button", { name: "桌面应用" }).click();
  await main.getByText("登录时启动 Navi 服务").first().waitFor();
  assert.equal(await main.getByRole("button", { name: /检查更新/ }).count(), 0, "检查更新只有一处");

  assert.deepEqual(errors, [], "页面没有报错");
  console.log("✓ 关于与更新：版本、检查更新、差最后一步的更新都在应用里");
} finally {
  await browser?.close();
  await web.close();
}
