// 设置导航里每一项在矮窗口里都够得着：文档本身不滚（styles/global.css），排不下的条目只能靠导航自己滚到。
// 曾经导航不滚，窗口缩到 480 高时「桌面应用」「运行日志」被裁在窗口外、滚也滚不到（第 1 轮审查）。
// 条目取最多的那一档（多人模式实例管理员 + 桌面壳），高度取两个桌面壳允许的最小值 480，再往下压一档。
// 跑：npm -w web run test:settings-nav-reach
import assert from "node:assert/strict";
import { launchChrome, startWebServer } from "./dom-stage.mjs";

const web = await startWebServer();
let browser;
try {
  browser = await launchChrome();
  const page = await browser.newPage({ viewport: { width: 1000, height: 480 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${web.origin}/scripts/fixtures/settings-nav-reach.html`);
  await page.getByRole("button", { name: "桌面应用" }).waitFor();

  for (const height of [480, 360]) {
    await page.setViewportSize({ width: 1000, height });
    const names = await page.locator(".settings-sidebar nav button").allTextContents();
    assert.ok(names.includes("用户") && names.includes("桌面应用") && names.includes("运行日志") && names.includes("关于与更新"), `导航条目取的是最多那一档：${names}`);
    for (const name of names) {
      const item = page.locator(".settings-sidebar nav button", { hasText: name }).first();
      await item.scrollIntoViewIfNeeded();
      const seen = await item.evaluate((node) => {
        const box = node.getBoundingClientRect();
        const nav = node.closest("nav").getBoundingClientRect();
        return { inNav: box.top >= nav.top - 1 && box.bottom <= nav.bottom + 1, inWindow: box.bottom <= innerHeight, doc: document.scrollingElement.scrollTop };
      });
      assert.deepEqual(seen, { inNav: true, inWindow: true, doc: 0 }, `${height}px 高时「${name}」滚得到、整个露在导航里，文档没被滚动`);
    }
    // 最后一项真点得到（不是被别的层盖着）
    await page.locator(".settings-sidebar nav button").last().click();
  }
  await page.getByRole("button", { name: "桌面应用" }).click();
  await page.getByRole("heading", { name: "桌面应用" }).waitFor();

  assert.deepEqual(errors, [], "页面没有报错");
  console.log("✓ 设置导航：矮窗口里每一项都能在导航里滚到、点到，文档本身不滚");
} finally {
  await browser?.close();
  await web.close();
}
