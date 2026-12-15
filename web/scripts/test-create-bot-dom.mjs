// 用真实 WorkspaceShell 控制 POST 的回包和 GET 的列表各自在什么时候到。
import assert from "node:assert/strict";
import { launchChrome, startWebServer } from "./dom-stage.mjs";
import { fetchLog, fetchesSettled, settlePage, trackFetches, waitUntil } from "./wait-until.mjs";

const web = await startWebServer();
let browser;
try {
  browser = await launchChrome();
  const page = await browser.newPage({ viewport: { width: 1366, height: 820 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const button = (name) => page.getByRole("button", { name, exact: true });
  const dialog = page.getByRole("dialog", { name: "新建 Bot" });
  const name = dialog.getByRole("textbox", { name: "名字" });
  const open = () => button("新建 Bot").click();
  const closed = () => dialog.waitFor({ state: "detached" });
  const bots = [];
  const posts = [];
  let afterLogout = false;
  await trackFetches(page, "/api/bots$");
  await page.route("**/api/bots", async (route) => {
    const request = route.request();
    if (request.method() === "GET") {
      return route.fulfill(afterLogout ? { status: 401, json: { error: "未登录" } } : { json: bots });
    }
    const id = String(posts.length + 1);
    const creationRequestId = request.headers()["x-navi-request-id"];
    const bot = { ...request.postDataJSON(), id, creationRequestId, taskId: "task-" + id, conversationStatus: "done" };
    posts.push({
      bot,
      success: () => route.fulfill({ status: 201, json: bot }),
      fail: (status, error) => route.fulfill({ status, json: { error } }),
    });
  });
  await page.goto(web.origin + "/scripts/fixtures/sidebar-remote-race.html?project=p1");
  const submit = async (text, simultaneous = false) => {
    const before = posts.length;
    await name.fill(text);
    if (simultaneous) {
      await button("创建").evaluate((button) => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        button.click();
      });
    } else await button("创建").click();
    await waitUntil(() => posts.length > before, "创建请求到达");
    await button("后台等待").waitFor();
    await page.keyboard.press("Enter");
    const issued = (await fetchLog(page)).filter((entry) => entry.method === "POST");
    assert.equal(issued.length, before + 1, "同一帧回车与点击、处理中再次回车均只发一次");
    const post = posts[before];
    assert.ok(post.bot.creationRequestId, "客户端传创建请求号");
    assert.equal(new Set(posts.map((p) => p.bot.creationRequestId)).size, posts.length, "独立提交使用不同请求号");
    return post;
  };

  await open();
  const first = await submit("一号", true);
  await button("后台等待").click();
  await closed();
  await button("任务模式").click();
  await open();
  await name.fill("第二份草稿");
  bots.push(first.bot);
  await first.success();
  await button("一号").waitFor();
  await settlePage(page);
  assert.equal(await name.inputValue(), "第二份草稿", "迟到的回包不能关掉新表单");
  assert.equal(new URL(page.url()).searchParams.has("bot"), false, "不能抢走当前工作区");

  const second = await submit("二号");
  await page.keyboard.press("Escape");
  await closed();
  await open();
  await name.fill("保留草稿");
  await second.fail(400, "头像文件不存在");
  const pinned = page.getByTestId("workspace-toast-pinned");
  await pinned.getByText(/二号.*头像文件不存在/).waitFor();
  await button("关闭提示").click();
  await pinned.waitFor({ state: "detached" });
  assert.equal(await name.inputValue(), "保留草稿", "收起后台提示不会关掉新表单");
  await dialog.locator('input[type="file"]').setInputFiles({ name: "not-image.txt", mimeType: "text/plain", buffer: Buffer.from("text") });
  const transient = page.getByTestId("workspace-toast-transient").filter({ hasText: "头像只收图片" });
  await transient.waitFor();
  assert.equal(await transient.evaluate((node) => {
    const scrim = document.querySelector(".task-modal-scrim");
    return Number(getComputedStyle(node.parentElement).zIndex) > Number(getComputedStyle(scrim).zIndex);
  }), true, "头像报错显示在遮罩上方");

  const rejected = await submit("填写有误");
  await rejected.fail(400, "名字无效");
  await dialog.getByRole("alert").filter({ hasText: "名字无效" }).waitFor();
  assert.equal(await name.isEditable(), true, "明确拒绝后可以修正再提交");

  // 已落库但回包一直不到，也没有事件。真实 fetch 到点后读列表，有匹配的请求号就收起弹窗。
  const timeout = await submit("三号");
  bots.push(timeout.bot);
  await dialog.waitFor({ state: "detached", timeout: 30_000 });
  await button("三号").waitFor();
  assert.equal(posts.length, 4, "超时对账不重发 POST");

  // 同名旧 Bot 不能把这次未确认的创建认成成功。回车和主按钮都只读列表。
  await open();
  const uncertain = await submit("三号");
  await uncertain.fail(500, "写入中断");
  await dialog.getByRole("alert").filter({ hasText: /未能确认.*写入中断/ }).waitFor();
  assert.equal(await button("创建").count(), 0);
  const recheck = button("重新核对");
  await recheck.waitFor();
  const reads = () => fetchLog(page).then((log) => log.filter((entry) => entry.method === "GET").length);
  const before = await reads();
  await page.keyboard.press("Enter");
  await waitUntil(async () => await reads() > before, "回车只重新核对");
  await recheck.waitFor();
  bots.push(uncertain.bot);
  await recheck.click();
  await closed();
  assert.equal(posts.length, 5, "重新核对期间没有第二次创建");

  await open();
  const proxyTimeout = await submit("四号");
  bots.push(proxyTimeout.bot);
  await proxyTimeout.fail(408, "请求超时");
  await closed();
  await button("四号").waitFor();

  // AuthGate 登出只卸载工作区，不会刷新页面。同时留一笔后台和一笔前台创建。
  await open();
  const background = await submit("后台退出");
  await button("后台等待").click();
  await closed();
  await open();
  const foreground = await submit("前台退出");
  await page.evaluate(() => window.__unmountWorkspace());
  await closed();
  afterLogout = true;
  const count = (await fetchLog(page)).length;
  await background.fail(500, "回包失败");
  await foreground.success();
  const settled = await fetchesSettled(page, count);
  assert.equal(settled.length, count, "卸载后不再读 Bot 列表，也就没有 401 重试");
  assert.deepEqual(errors, []);
  console.log("create bot dialog ok");
} finally {
  await browser?.close();
  await web.close();
}
