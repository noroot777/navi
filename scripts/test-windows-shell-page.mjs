// Windows 桌面壳塞进每份文档的那段脚本（desktop/windows/shell/src/page.js），在真 Chromium 里跑：
//   · 左上角三颗窗口按钮各报各的，按它们不让输入框失焦；最大化后换成「还原」；页面拿到让位的两个长度；
//   · 标题栏那一条的空白处能拖、双击放大，按钮、盖在上面的菜单、那一条以下都不算；页面用 --window-drag 能改；
//   · 没有 navi-window-chrome 那行 meta 的文档：撤掉按钮、不留位、报 titlebar，点顶上也不拖；
//   · 页面里的 iframe（WebView2 照样塞进去）：不画按钮、不当自己在壳里、不碰 History，也不替主页面报东西；
//   · 壳自己那一屏（tauri.localhost）只有窗口按钮这一半，不报尺寸和地址。
// 按钮真按下去窗口怎么动、窗口开多大要在 Windows 上跑 desktop/windows/scripts/shell-check.mjs。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { launchChrome } from "../web/scripts/dom-stage.mjs";

const script = readFileSync(new URL("../desktop/windows/shell/src/page.js", import.meta.url), "utf8");
const META = `<meta name="navi-window-chrome" content="overlay">`;
const BODY = `<style>body{margin:0}#field{position:absolute;top:100px}#bar{position:absolute;top:40px;left:0;width:300px;height:30px;--window-drag:drag}
  #menu{position:absolute;top:0;left:300px;width:100px;height:80px;--window-drag:no-drag}#link{position:absolute;top:0;left:200px}</style>
  <input id="field"><div id="bar">顶栏</div><div id="menu">菜单</div><button id="link">按钮</button>`;

const browser = await launchChrome();
try {
  const open = async (url, html) => {
    const page = await browser.newPage({ viewport: { width: 800, height: 500 } });
    await page.addInitScript(`window.__posts = []; window.__TAURI_INTERNALS__ = { invoke: (name, args) => { window.__posts.push(args.kind ?? name); } };`);
    await page.addInitScript(script);
    await page.route("**/*", (route) => route.fulfill({ contentType: "text/html; charset=utf-8", body: html }));
    await page.goto(url);
    return page;
  };
  const taken = (page) => page.evaluate(() => window.__posts.splice(0));
  const drag = async (page, x, y) => {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 12, y + 6);
    await page.mouse.up();
    return taken(page);
  };
  const lengths = (page) => page.evaluate(() => ["--window-titlebar-height", "--window-controls-width"]
    .map((name) => document.documentElement.style.getPropertyValue(name)));

  {
    const page = await open("http://navi.test/", `<!doctype html><html data-window-size="work"><head>${META}</head><body>${BODY}</body></html>`);
    assert.deepEqual(await taken(page), ["overlay", "size:work"]);
    assert.deepEqual(await lengths(page), ["32px", "90px"]);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.windowShell), "windows");
    const boxes = await page.locator("#navi-window-controls button").evaluateAll((all) => all.map((button) => [button.getAttribute("aria-label"), button.getBoundingClientRect().left]));
    assert.deepEqual(boxes, [["关闭窗口", 0], ["最小化窗口", 30], ["最大化窗口", 60]], "从左上角起：关闭、最小化、最大化");

    await page.locator("#field").focus();
    for (const [name, kind] of [["关闭窗口", "window:close"], ["最小化窗口", "window:minimize"], ["最大化窗口", "window:zoom"]]) {
      await page.getByRole("button", { name }).click();
      assert.deepEqual(await taken(page), [kind]);
    }
    assert.equal(await page.evaluate(() => document.activeElement.id), "field", "按窗口按钮不让输入框失焦");
    await page.evaluate(() => window.__naviWindowMaximized(true));
    await page.getByRole("button", { name: "还原窗口" }).waitFor();
    await page.evaluate(() => window.__naviWindowMaximized(false));
    await page.getByRole("button", { name: "最大化窗口" }).waitFor();

    assert.deepEqual(await drag(page, 500, 10), ["window:drag"], "顶上那一条的空白处能拖");
    assert.equal(await page.evaluate(() => document.activeElement.id), "", "点空白处照旧让输入框失焦");
    assert.deepEqual(await drag(page, 100, 50), ["window:drag"], "页面划进来的顶栏能拖");
    assert.deepEqual(await drag(page, 82, 10), [], "从窗口按钮上拖出去不算拖窗口");
    assert.deepEqual(await drag(page, 215, 8), [], "页面的按钮上不拖");
    assert.deepEqual(await drag(page, 350, 10), [], "页面划出去的不拖");
    assert.deepEqual(await drag(page, 500, 200), [], "那一条以下不拖");
    await page.mouse.dblclick(500, 10);
    assert.deepEqual(await taken(page), ["window:zoom"], "双击空白处放大");

    await page.evaluate(() => history.pushState(null, "", "/?task=1"));
    assert.deepEqual(await taken(page), ["url:http://navi.test/?task=1"]);
    await page.close();
    console.log("✓ 窗口按钮、拖动、双击，和页面报回来的事");
  }

  {
    const page = await open("http://navi.test/plain", `<!doctype html><title>plain</title><h1>plain</h1>`);
    assert.deepEqual(await taken(page), ["titlebar"]);
    assert.deepEqual(await lengths(page), ["0px", "0px"]);
    assert.equal(await page.locator("#navi-window-controls").count(), 0, "不会让位的页面上不画按钮");
    assert.deepEqual(await drag(page, 500, 10), []);
    await page.close();
    console.log("✓ 不认约定的页面退回系统标题栏");
  }

  {
    const page = await browser.newPage({ viewport: { width: 800, height: 500 } });
    await page.addInitScript(`window.__posts = []; window.__nativePush = History.prototype.pushState; window.__TAURI_INTERNALS__ = { invoke: (name, args) => { window.__posts.push(args.kind ?? name); } };`);
    await page.addInitScript(script);
    await page.route("**/*", (route) => {
      const inner = route.request().url().includes("/inner");
      const head = `<!doctype html><html data-window-size="work"><head>${META}</head>`;
      return route.fulfill({ contentType: "text/html; charset=utf-8", body: inner ? `${head}<body>${BODY}</body></html>` : `${head}<body><iframe src="/inner" width="600" height="300"></iframe></body></html>` });
    });
    await page.goto("http://navi.test/");
    const inside = await page.frames()[1].evaluate(() => {
      const native = History.prototype.pushState === window.__nativePush;
      history.pushState(null, "", "/inner?x=1");
      return {
        native, posts: window.__posts, controls: Boolean(document.querySelector("#navi-window-controls")), shell: document.documentElement.dataset.windowShell ?? null,
        app: typeof window.__naviApp, notify: typeof window.__naviNotify, titlebar: document.documentElement.style.getPropertyValue("--window-titlebar-height"),
      };
    });
    assert.deepEqual(inside, { native: true, posts: [], controls: false, shell: null, app: "undefined", notify: "undefined", titlebar: "" });
    assert.equal(await page.locator("#navi-window-controls").count(), 1, "主页面照常有按钮");
    await page.close();
    console.log("✓ 页面里的 iframe 不当自己在壳里");
  }

  {
    const page = await open("http://tauri.localhost/", `<!doctype html><html data-window-size="setup"><body>${BODY}</body></html>`);
    assert.deepEqual(await taken(page), ["overlay"]);
    await page.getByRole("button", { name: "关闭窗口" }).click();
    assert.deepEqual(await taken(page), ["window:close"]);
    await page.evaluate(() => history.pushState(null, "", "/x"));
    assert.deepEqual(await taken(page), []);
    await page.close();
    console.log("✓ 壳自己那一屏也有窗口按钮");
  }
} finally {
  await browser.close();
}
process.exit(0);
