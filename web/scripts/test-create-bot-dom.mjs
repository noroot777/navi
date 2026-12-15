// 用已有的 WorkspaceShell 夹具，控制 POST 的回包和 GET 的列表各自在什么时候到。
import assert from "node:assert/strict";
import { launchChrome, startWebServer } from "./dom-stage.mjs";
import { settlePage, waitUntil } from "./wait-until.mjs";

const web = await startWebServer();
let browser;
try {
  browser = await launchChrome();
  const page = await browser.newPage({ viewport: { width: 1366, height: 820 } });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const dialog = page.getByRole("dialog", { name: "新建 Bot" });
  const name = dialog.getByRole("textbox", { name: "名字" });
  const bots = [];
  const pending = [];
  await page.route("**/api/bots", async (route) => {
    const request = route.request();
    if (request.method() === "GET") return route.fulfill({ json: bots });
    const id = String(bots.length + 1);
    const bot = { ...request.postDataJSON(), id, taskId: "task-" + id, conversationStatus: "done" };
    bots.push(bot);
    pending.push(() => route.fulfill({ status: 201, json: bot }));
  });
  await page.goto(web.origin + "/scripts/fixtures/sidebar-remote-race.html?project=p1");
  const submit = async (text) => {
    await name.fill(text);
    await button("创建").click();
    await waitUntil(() => pending.length > 0, "创建请求到达");
    await button("后台等待").waitFor();
    await page.keyboard.press("Enter");
  };

  await button("新建 Bot").click();
  await submit("一号");
  await button("后台等待").click();
  await dialog.waitFor({ state: "detached" });
  await button("任务模式").click();
  await button("新建 Bot").click();
  await name.fill("第二份草稿");
  await pending.shift()();
  await button("一号").waitFor();
  await settlePage(page);
  assert.equal(await name.inputValue(), "第二份草稿", "迟到的回包不能关掉新表单");
  assert.equal(new URL(page.url()).searchParams.has("bot"), false, "不能抢走当前工作区");

  await submit("二号");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  await pending.shift()();
  await button("二号").waitFor();

  // 第三次服务端已落库，但没有回包，也没有事件。用真实 fetch 的超时信号结束等待。
  await button("新建 Bot").click();
  await submit("三号");
  await dialog.getByText(/未能确认/).waitFor({ timeout: 30_000 });
  assert.equal(await name.inputValue(), "三号");
  await button("取消").click();
  await button("三号").waitFor();
  assert.equal(bots.length, 3, "等待期间按回车和超时对账都不能重复创建");
  console.log("create bot dialog ok");
} finally {
  await browser?.close();
  await web.close();
}
