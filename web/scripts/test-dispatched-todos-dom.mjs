// 子任务上记的「N 待办」：右侧「子任务」格每一行挂它自己的，收起来的那一层挂到收起它的那一行 /
// 「N 条已验收」那颗键上；侧栏不画子任务，名下整棵的待办一起挂到最外层那一行，指上去说是哪条的。
import assert from "node:assert/strict";
import { launchChrome, startWebServer } from "./dom-stage.mjs";
import { WAIT_TIMEOUT_MS } from "./wait-until.mjs";

const web = await startWebServer();
let browser;
try {
  browser = await launchChrome();
  const page = await browser.newPage();
  page.setDefaultTimeout(WAIT_TIMEOUT_MS);
  const failures = [];
  page.on("pageerror", (error) => failures.push(error.message));
  await page.goto(`${web.origin}/scripts/fixtures/dispatched-attention.html`);
  await page.evaluate(() => {
    window.__server.add({ id: "kid-d", title: "已经验收的那条", dispatchedBy: "lead", status: "done", stage: "accepted" });
    window.__server.add({ id: "mid", title: "再往下一层", dispatchedBy: "kid-b", status: "done" });
    window.__server.add({ id: "grand", title: "孙一层", dispatchedBy: "mid", status: "running" });
    window.__server.todos([
      { taskId: "lead", text: "收尾时写周报" },
      { taskId: "kid-a", text: "看一下迁移脚本" },
      { taskId: "kid-c", text: "确认接口名" },
      { taskId: "kid-c", text: "补空状态" },
      { taskId: "kid-d", text: "验收完回头补文档" },
      { taskId: "grand", text: "孙一层的截图要换" },
    ]);
  });
  await page.reload();
  const row = (id) => page.locator(`[data-subtask-id="${id}"]`);
  const tag = (locator) => locator.locator(".workspace-task-todo");
  const tipOf = async (locator) => {
    await locator.hover();
    const tip = page.getByRole("tooltip");
    await tip.waitFor();
    const text = await tip.innerText();
    await page.mouse.move(0, 0);
    await tip.waitFor({ state: "detached" });
    return text;
  };
  await row("kid-a").waitFor();

  // 侧栏：子任务不单独成行，名下整棵记的待办都挂到最外层那一行，自己的排前面。
  const side = page.locator('[data-task-id="lead"]');
  assert.equal(await tag(side).innerText(), "6 待办");
  assert.equal(await tipOf(tag(side)), "收尾时写周报\n「第一条派出去的」看一下迁移脚本\n「第三条派出去的」确认接口名\n还有 3 条");

  // 「子任务」格：每一行挂它自己的，名下那一层铺开着时不重复算。
  assert.equal(await tag(row("kid-a")).innerText(), "1 待办");
  assert.equal(await tag(row("kid-c")).innerText(), "2 待办");
  assert.equal(await tipOf(tag(row("kid-c"))), "确认接口名\n补空状态");
  assert.equal(await tag(row("kid-b")).count(), 0, "名下那一层铺开着，孙一层的待办挂在它自己那一行上");
  assert.equal(await tag(row("grand")).innerText(), "1 待办");

  // 收起名下那一层：收进去的那几条记的待办挂到收起它们的那一行上，说是哪条的。
  await row("kid-b").locator(".dispatched-fold").click();
  await row("grand").waitFor({ state: "detached" });
  assert.equal(await tag(row("kid-b")).innerText(), "1 待办");
  assert.equal(await tipOf(tag(row("kid-b"))), "「孙一层」孙一层的截图要换");

  // 「N 条已验收」收着：里面那几条的待办挂在这颗键上；打开以后回到各自那一行。
  const accepted = page.locator(".dispatched-accepted");
  assert.match(await accepted.innerText(), /1 条已验收\s*1 待办/);
  await accepted.click();
  await row("kid-d").waitFor();
  assert.equal(await tag(accepted).count(), 0);
  assert.equal(await tag(row("kid-d")).innerText(), "1 待办");

  // 点那枚标签跟点标题一样：进那条任务。
  await tag(row("kid-a")).click();
  await page.locator('[data-pane="kid-a"]').waitFor();
  assert.deepEqual(failures, []);
  console.log("✓ 子任务的待办：右侧每行挂自己的、收起的挂到收起处，侧栏最外层那一行汇总整棵");
} finally { await browser?.close(); await web.close(); }
