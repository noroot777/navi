// 文档本身永远不滚：设置页往下一拖，滚动区滚到头的余量曾接着滚文档，整页被提上去、状态栏底下露出一截窗口底色
// （mac、Windows 都有）。撑高文档的是逃出滚动区的绝对定位元素；规矩在 styles/global.css 的 html / body 上。
// 跑：npm -w web run test:document-no-scroll
import assert from "node:assert/strict";
import { launchChrome, startWebServer } from "./dom-stage.mjs";

const web = await startWebServer();
let browser;
try {
  browser = await launchChrome();
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${web.origin}/scripts/fixtures/document-no-scroll.html`);
  await page.locator("[data-portal]").waitFor({ state: "attached" });
  const doc = () => page.evaluate(() => ({
    top: document.scrollingElement.scrollTop,
    height: document.scrollingElement.scrollHeight,
    viewport: innerHeight,
  }));

  assert.deepEqual(await doc(), { top: 0, height: 700, viewport: 700 }, "逃出来的元素没把文档撑高");

  // 滚轮把滚动区滚到头，再接着滚
  await page.mouse.move(500, 350);
  for (let i = 0; i < 20; i += 1) await page.mouse.wheel(0, 400);
  await page.waitForFunction(() => {
    const scroller = document.querySelector("[data-scroller]");
    return scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1;
  });
  await page.mouse.wheel(0, 400);
  await page.waitForTimeout(200);
  assert.equal((await doc()).top, 0, "滚动区滚到头，余量没有接着滚文档");

  // 焦点落到逃出来的那个元素上、程序去滚 portal：都滚不动文档
  await page.locator("[data-escaped]").focus();
  await page.locator("[data-portal]").evaluate((node) => node.scrollIntoView());
  await page.evaluate(() => window.scrollTo(0, 5000));
  assert.equal((await doc()).top, 0, "焦点、scrollIntoView、scrollTo 都滚不动文档");

  // 体检本身得有牙：撤掉根上的规矩，同样的页面文档就被撑高了
  await page.addStyleTag({ content: "html, body { overflow: visible !important; position: static !important; }" });
  assert.ok((await doc()).height > 700, "撤掉规矩后夹具真的会把文档撑高");

  assert.deepEqual(errors, [], "页面没有报错");
  console.log("✓ 文档本身不滚：滚动区里逃出来的、挂在 body 上的都撑不高它，滚轮、焦点、程序滚动都滚不动");
} finally {
  await browser?.close();
  await web.close();
}
