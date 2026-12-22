// 经 Hub 打开时的预览入口（docs/hub.md 第 13 节）。跑：npm -w web run test:hub-preview-dom
//
//   ① Hub 没配预览域名、或者 Hub 太旧没报这一项：入口一个都没有；配好以后不刷新就出来，清掉就收起；
//   ② 开着的那份是本机直连起的：不给打不开的 localhost 链接，那颗键变成「重开预览」，点了是重新起、不是关掉；
//   ③ 走代理的：链接和内嵌页面都是本站的打开地址、带着机器编号，内嵌那一帧关在沙箱里；
//   ④ 预览的是 Navi 自己：说一句未登录；别的应用不说；
//   ⑤ 手机宽度：键和内嵌页面都在屏幕里，不横向溢出。
import assert from "node:assert/strict";
import { launchChrome, startWebServer } from "./dom-stage.mjs";
import { waitUntil } from "./wait-until.mjs";

const web = await startWebServer();
const GATEWAY = `${web.origin}/api/tasks/T-1/preview/open/main?machine=aaaa1111`;
let browser;
try {
  browser = await launchChrome();
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  await page.route(/\/preview\/open\//, (route) => route.fulfill({ contentType: "text/html", body: "<h1>被预览的应用</h1>" }));
  const show = async (query) => { await page.goto(`${web.origin}/scripts/fixtures/hub-preview.html?${query}`); await page.getByRole("button", { name: "派审查" }).waitFor(); };
  const key = (name) => page.getByRole("button", { name, exact: true });
  const link = page.getByRole("link", { name: "在新窗口打开预览" });
  const frame = page.locator('iframe[title="任务页面预览"]');
  const calls = () => page.evaluate(() => window.__stage.calls);

  // ①
  for (const query of ["preview=0&mode=proxied", "mode=proxied"]) {
    await show(query);
    assert.equal(await page.getByRole("button", { name: /预览/ }).count(), 0, `${query}：还留着预览的键`);
    assert.equal(await link.count() + await frame.count(), 0, `${query}：还留着预览的链接或页面`);
  }
  await page.evaluate(() => window.__stage.configure(true));
  await key("关闭预览").waitFor();
  await frame.waitFor();
  await page.evaluate(() => window.__stage.configure(false));
  await key("关闭预览").waitFor({ state: "detached" });
  await frame.waitFor({ state: "detached" });

  // ②
  await show("preview=1&mode=direct");
  await key("重开预览").waitFor();
  assert.equal(await page.locator('a[href*="51048"]').count(), 0, "经 Hub 给了那台电脑上的端口");
  assert.equal(await link.count(), 0);
  await key("重开预览").click();
  await key("关闭预览").waitFor();
  assert.deepEqual([(await calls()).starts, (await calls()).stops], [1, 0], "重开是重新起，不是关掉");
  assert.deepEqual((await calls()).opens, [GATEWAY]);

  // ③
  await link.waitFor();
  assert.equal(await link.getAttribute("href"), GATEWAY);
  assert.match(await link.getAttribute("rel"), /noreferrer/);
  await frame.waitFor();
  const src = new URL(await frame.getAttribute("src"), web.origin);
  assert.deepEqual([src.origin, src.pathname, src.searchParams.get("machine")], [web.origin, "/api/tasks/T-1/preview/open/main", "aaaa1111"]);
  assert.doesNotMatch(await frame.getAttribute("sandbox"), /allow-same-origin/);
  assert.deepEqual((await calls()).unmarked, [], "有请求没说是哪一台电脑");
  assert.equal(await page.getByText(/未登录/).count(), 0, "预览的不是 Navi，却说了未登录");

  // ④
  await show("preview=1&mode=off&own=1");
  await key("打开预览").click();
  await waitUntil(async () => /未登录/.test(await page.getByTestId("notices").innerText()), "打开时说一句是未登录的");
  await page.locator(".preview-workspace").getByText(/未登录/).first().waitFor();

  // ⑤
  await page.setViewportSize({ width: 390, height: 780 });
  await show("preview=1&mode=proxied");
  await frame.waitFor();
  for (const [name, target] of [["关闭预览", key("关闭预览")], ["内嵌页面", frame], ["放大预览", page.getByRole("button", { name: "放大预览" })]]) {
    const box = await target.boundingBox();
    assert(box && box.x >= 0 && box.x + box.width <= 390 && box.width > 0, `手机宽度下「${name}」不在屏幕里：${JSON.stringify(box)}`);
  }
  assert((await frame.boundingBox()).height >= 300, "手机宽度下页面被挤得看不见");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390, "横向溢出了");

  console.log("hub preview: 入口跟着 Hub 的设置出没、直连的重开、地址带机器编号、Navi 自己未登录、手机宽度 ok");
} finally {
  await browser?.close();
  await web.close();
}
