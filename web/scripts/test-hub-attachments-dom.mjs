// 经 Hub 打开时会话里的图（docs/hub-routes.md「其余数据」），真浏览器、手机宽度、真 AuthGate，接口打桩：
//   · 身份状态是 Hub 答的、不带附件目录（附件在本机上）：目录改问本机，贴的附件、正文里的图、审查证据都画得出来，
//     点得开大图；取图的地址带机器编号，绑了几台时不会被 409 挡下；刚传上去、还没发的预览也带；
//   · 打开时那台不在线：工作台和页顶那句「不在线」照常出来，不拦成整页错误；连回来后不用刷新，图自己出来；
//   · 在线但一时问不到、迟迟不答：照样开画，问到了图再出来；老服务没有这条接口（404）时照常进；
//   · 直接开在本机上：目录随身份状态来，不多问一次。
//
// 跑法：npm -w web run test:hub-attachments-dom
import assert from "node:assert/strict";
import { launchChrome, startWebServer } from "./dom-stage.mjs";

const MACHINE = "aaaa1111";
const ROOT = "/Users/someone/Library/Application Support/dev.navi.mac";
const ROOTS = { uploads: `${ROOT}/uploads`, runs: [`${ROOT}/runs`] };
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const FIXTURE = "/scripts/fixtures/hub-attachments.html";

const web = await startWebServer();
let browser;
try {
  browser = await launchChrome();

  /** `online`、`roots` 是那台本机此刻在不在线、那条接口怎么答，改了下一次问就变；`roots` 为 null = 一直不答。 */
  const open = async ({ viaHub = true, online = true, roots = { status: 200, body: ROOTS } } = {}) => {
    const stage = { online, roots, asked: 0, images: [] };
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    await context.route("**/api/**", (route) => {
      const url = new URL(route.request().url());
      const json = (status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
      const base = { needsSetup: false, needsAccessKey: false, needsOnboarding: false, localOnly: false, desktopApp: false, rootDir: null, homeDir: null };
      if (url.pathname === "/api/auth/state") {
        return json(200, viaHub ? {
          ...base, mode: "multi", workplace: "local", user: { id: "u1", name: "张三", role: "admin" }, resourceRoots: null,
          hub: {
            bound: true, pick: "ok", machine: { id: MACHINE, name: "公司 Mac" }, online: stage.online, version: "0.6.0", webHash: null, lastSeen: null,
            transport: "upgrade", since: null, webOnHub: true, hubVersion: "0.6.0",
          },
        } : { ...base, mode: "single", workplace: "server", user: null, resourceRoots: ROOTS });
      }
      // 绑了几台时，没带编号的请求 Hub 一律 409。
      if (viaHub && url.searchParams.get("machine") !== MACHINE) return json(409, { error: "没说是哪台电脑", hubMachine: "unspecified" });
      if (url.pathname === "/api/resource-roots") { stage.asked += 1; return stage.roots && json(stage.roots.status, stage.roots.body); }
      if (url.pathname === "/api/uploads" && route.request().method() === "POST") {
        return json(200, { id: "new", path: `${ROOT}/uploads/yzabcdefghij-new.png`, url: "/api/uploads/yzabcdefghij-new.png", name: "新图.png", kind: "image" });
      }
      if (url.pathname.startsWith("/api/uploads/") || url.pathname === "/api/tasks/T1/review/file") {
        stage.images.push(url.pathname);
        return route.fulfill({ status: 200, contentType: "image/png", body: PNG });
      }
      return json(404, { error: "没有打桩" });
    });
    const page = await context.newPage();
    await page.goto(`${web.origin}${FIXTURE}${viaHub ? `?machine=${MACHINE}` : ""}`);
    return { stage, page, context };
  };
  /** 等这一格里 `count` 张图都真的解出了像素。 */
  const loaded = (page, selector, count) => page.waitForFunction(([where, want]) => {
    const images = [...document.querySelectorAll(`${where} img`)];
    return images.length === want && images.every((image) => image.complete && image.naturalWidth > 0);
  }, [selector, count]);

  {
    const { page, stage, context } = await open();
    await loaded(page, "#attached", 1);
    await loaded(page, "#written", 2);
    await loaded(page, "#turn", 1);
    assert.ok(stage.images.includes("/api/tasks/T1/review/file"), "审查证据走证据接口");

    await page.locator("#attached img").tap();
    await loaded(page, ".image-preview-lightbox", 1);
    await page.getByRole("button", { name: "关闭图片预览" }).tap();

    await page.getByRole("button", { name: "上传" }).tap();
    await loaded(page, "#composer", 1);
    await context.close();
  }

  /** 图还没出来、页面已经能用；随后不刷新，三处的图都自己出来。 */
  const catchesUp = async (page, recover) => {
    await page.locator("#attached").waitFor();
    assert.equal(await page.locator("#attached img").count(), 0);
    await page.evaluate(() => { window.sameDocument = true; });
    recover();
    await page.waitForFunction(() => document.querySelectorAll("#attached img, #written img, #turn img").length === 4, null, { timeout: 30_000 });
    for (const [where, count] of [["#attached", 1], ["#written", 2], ["#turn", 1]]) await loaded(page, where, count);
    assert.equal(await page.evaluate(() => window.sameDocument), true, "没有整页重开");
  };

  {
    const away = { status: 503, body: { error: "你的 Navi 不在线", hubOffline: true, bound: true, lastSeen: null } };
    const { page, stage, context } = await open({ online: false, roots: away });
    await page.locator(".hub-notice", { hasText: "不在线" }).waitFor();
    assert.equal(await page.getByText("连不上 Navi").count(), 0, "不拦成整页错误");
    await catchesUp(page, () => { stage.online = true; stage.roots = { status: 200, body: ROOTS }; });
    assert.equal(await page.locator(".hub-notice").count(), 0);
    await context.close();
  }

  {
    const { page, stage, context } = await open({ roots: { status: 502, body: { error: "转发到你的 Navi 时连接断了" } } });
    await catchesUp(page, () => { stage.roots = { status: 200, body: ROOTS }; });
    await context.close();
  }

  {
    const { page, context } = await open({ roots: null });
    await page.locator("#attached").waitFor({ timeout: 8_000 });
    await context.close();
  }

  {
    const { page, stage, context } = await open({ roots: { status: 404, body: { error: "not found" } } });
    await page.locator("#attached").waitFor();
    assert.ok(stage.asked > 0);
    await context.close();
  }

  {
    const { page, stage, context } = await open({ viaHub: false });
    await loaded(page, "#attached", 1);
    assert.equal(stage.asked, 0, "直接开在本机上不多问一次");
    await context.close();
  }
  console.log("✓ hub-attachments-dom");
} finally {
  await browser?.close();
  await web.close();
}
