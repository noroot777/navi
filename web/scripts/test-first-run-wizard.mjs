// 首启向导三站的版面。跑：npm -w web run test:first-run-wizard
//
// 用户报的现象（2026-12-23）：注册智能体那一屏很粗糙、按钮会折行，底下的「下一步」有时被提示挡住。
// 钉四条：
//   ① 哪一档宽度下，按钮和状态字都是一行，也不伸出右栏；
//   ② 正文装不下时是滚动，不是压扁 —— 清单带 overflow: hidden，在 flex 列里没有最小高度，
//      注册好的执行器曾经被挤成一条线，注册完什么都看不见；
//   ③ 报错提示出来时，「跳过 / 下一步」照样整颗露着、点得到；
//   ④ 注册一家，那一行留在原地变成「已注册」，「下一步」随之可按、「跳过」收起。
import assert from "node:assert/strict";
import { launchChrome, startWebServer } from "./dom-stage.mjs";

const STEPS = ["供应商", "执行器", "项目"];
// 980 是桌面 app 首启那扇小窗；861 / 860 是左栏收成顶条的那条线的两边。
const WIDTHS = [1440, 980, 861, 860, 720, 390];

const web = await startWebServer();
let browser;

/** 折了行的按钮 / 伸出右栏的东西 / 被压扁的块 / 被截断的智能体名字。都该是空的。 */
const layoutFaults = (page) => page.evaluate(() => {
  const main = document.querySelector(".onboarding-main");
  const right = main.getBoundingClientRect().right;
  const label = (node) => `${node.className || node.tagName}「${node.textContent.trim().slice(0, 20)}」`;
  const lines = (node) => {
    const tops = new Set();
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const range = document.createRange();
      range.selectNodeContents(walker.currentNode);
      for (const rect of range.getClientRects()) if (rect.width) tops.add(Math.round(rect.bottom));
    }
    return tops.size;
  };
  return {
    // 两行字的卡片式按钮（协议、项目）各行是独立的块，不算折行。
    wrapped: [...main.querySelectorAll("button, .onboarding-registered, .onboarding-needs-upgrade, .ui-status-chip")]
      .filter((node) => !node.querySelector("b, small") && lines(node) > 1).map(label),
    spilled: [...main.querySelectorAll("*")].filter((node) => node.getBoundingClientRect().right > right + 1).map(label),
    squashed: [...document.querySelector(".onboarding-body").children]
      .filter((node) => node.scrollHeight > node.clientHeight + 2).map(label),
    clipped: [...main.querySelectorAll(".onboarding-agent-name b")]
      .filter((node) => node.scrollWidth > node.clientWidth).map(label),
  };
});
const CLEAN = { wrapped: [], spilled: [], squashed: [], clipped: [] };

const rail = (page, name) => page.locator(".onboarding-rail").getByRole("button", { name, exact: true });

async function open(query, width) {
  const page = await browser.newPage({ viewport: { width, height: 660 } });
  await page.emulateMedia({ reducedMotion: "reduce" });
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${web.origin}/scripts/fixtures/first-run-wizard.html${query}`);
  await page.locator(".onboarding-body :is(.provider-form, .onboarding-rows)").first().waitFor();
  return page;
}
const errors = [];

try {
  browser = await launchChrome();

  // ①② 空机器和配过的机器，三站，各档宽度。
  for (const query of ["", "?seeded"]) {
    const page = await open(query, 1440);
    for (const step of STEPS) {
      await rail(page, step).click();
      if (step === "执行器") await page.getByText("OpenCode", { exact: true }).waitFor();
      // 选了 OpenAI 协议表单最长：多一块「协议转换」，再加默认模型那一行两颗按钮。
      if (step === "供应商" && !query) await page.getByRole("radio", { name: /OpenAI/ }).click();
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 660 });
        assert.deepEqual(await layoutFaults(page), CLEAN, `${width}px「${step}」${query || "空机器"}`);
      }
    }
    await page.close();
  }

  // 体检得有牙：把「不许压扁」撤掉，配过的机器上那张清单必须被抓出来。
  {
    const page = await open("?seeded", 980);
    await rail(page, "执行器").click();
    await page.getByText("OpenCode", { exact: true }).waitFor();
    await page.addStyleTag({ content: ".onboarding-body > * { flex: 0 1 auto !important; }" });
    // 插进去的样式要到下一轮样式计算才生效，等它真的落到清单上再量。
    await page.waitForFunction(() => getComputedStyle(document.querySelector(".onboarding-rows")).flexShrink === "1");
    assert.equal((await layoutFaults(page)).squashed.length, 1, "撤掉 flex: none 之后清单应当被压扁");
    await page.close();
  }

  // 首启只问接通供应商必需的几项。
  {
    const page = await open("", 980);
    await page.getByRole("radio", { name: /Anthropic/ }).click();
    await page.getByRole("button", { name: "测试模型" }).waitFor();
    assert.equal(await page.getByText("选择器里的模型列表").count(), 0, "模型列表来源该留给设置页");
    assert.equal(await page.getByRole("button", { name: "取消" }).count(), 0, "没有供应商时没有可以取消回去的地方");
    await page.close();
  }

  // ③④ 桌面小窗里走一遍注册。
  for (const width of [980, 390]) {
    const page = await open("", width);
    await rail(page, "执行器").click();
    const names = page.locator(".onboarding-agent-name b");
    await names.first().waitFor();
    const before = await names.allTextContents();
    const next = page.getByRole("button", { name: "下一步" });
    const skip = page.getByRole("button", { name: "跳过" });
    assert.equal(await next.isDisabled(), true);

    await page.getByRole("button", { name: "注册 OpenCode" }).click();
    const toast = page.locator(".workspace-toast.is-visible");
    await toast.waitFor();
    const toastBox = await toast.boundingBox();
    for (const button of [next, skip]) {
      const box = await button.boundingBox();
      const apart = toastBox.y + toastBox.height <= box.y || toastBox.y >= box.y + box.height
        || toastBox.x + toastBox.width <= box.x || toastBox.x >= box.x + box.width;
      assert.ok(apart, `${width}px 提示盖住了「${await button.textContent()}」：${JSON.stringify({ toastBox, box })}`);
    }

    await page.getByRole("button", { name: "注册 Claude Code" }).click();
    const row = page.locator(".onboarding-rows > li").filter({ hasText: "Claude Code" });
    await row.getByText("已注册").waitFor();
    assert.deepEqual(await names.allTextContents(), before, "注册之后每一行都该留在原地");
    assert.equal(await next.isDisabled(), false);
    assert.equal(await skip.count(), 0, "配好了就只剩「下一步」");
    await page.close();
  }

  assert.deepEqual(errors, [], `页面不应抛错：${errors.join(" / ")}`);
  console.log("first run wizard: ok");
} finally {
  await browser?.close();
  await web.close();
}
