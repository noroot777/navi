// 经 Hub 打开时会话里的图（docs/hub-routes.md「其余数据」），真浏览器、手机宽度、真 AuthGate，接口打桩：
//   · 身份状态是 Hub 答的、不带附件目录（附件在本机上）：目录改问本机，贴的附件、正文里的图、审查证据都画得出来，
//     点得开大图；取图的地址带机器编号，绑了几台时不会被 409 挡下；刚传上去、还没发的预览也带；
//   · 问不到目录：说清原因、点重试就好，不画一个图全没了的工作台；老服务没有这条接口（404）时照常进；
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

  /** `roots` 是本机那条接口此刻的答复，改了下一次问就变。 */
  const open = async ({ viaHub = true, roots = { status: 200, body: ROOTS } } = {}) => {
    const stage = { roots, asked: 0, images: [] };
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    await context.route("**/api/**", (route) => {
      const url = new URL(route.request().url());
      const json = (status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
      const base = { needsSetup: false, needsAccessKey: false, needsOnboarding: false, localOnly: false, desktopApp: false, rootDir: null, homeDir: null };
      if (url.pathname === "/api/auth/state") {
        return json(200, viaHub ? {
          ...base, mode: "multi", workplace: "local", user: { id: "u1", name: "张三", role: "admin" }, resourceRoots: null,
          hub: {
            bound: true, pick: "ok", machine: { id: MACHINE, name: "公司 Mac" }, online: true, version: "0.6.0", webHash: null, lastSeen: null,
            transport: "upgrade", since: null, webOnHub: true, hubVersion: "0.6.0",
          },
        } : { ...base, mode: "single", workplace: "server", user: null, resourceRoots: ROOTS });
      }
      // 绑了几台时，没带编号的请求 Hub 一律 409。
      if (viaHub && url.searchParams.get("machine") !== MACHINE) return json(409, { error: "没说是哪台电脑", hubMachine: "unspecified" });
      if (url.pathname === "/api/resource-roots") { stage.asked += 1; return json(stage.roots.status, stage.roots.body); }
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
    assert.ok(stage.images.includes("/api/tasks/T1/review/file"), "审查证据走证据接口");

    await page.locator("#attached img").tap();
    await loaded(page, ".image-preview-lightbox", 1);
    await page.getByRole("button", { name: "关闭图片预览" }).tap();

    await page.getByRole("button", { name: "上传" }).tap();
    await loaded(page, "#composer", 1);
    await context.close();
  }

  {
    const { page, stage, context } = await open({ roots: { status: 503, body: { error: "你的 Navi 不在线", hubOffline: true, bound: true, lastSeen: null } } });
    await page.getByText("你的 Navi 不在线").waitFor();
    assert.equal(await page.locator("#attached").count(), 0, "不画一个图全没了的工作台");
    stage.roots = { status: 200, body: ROOTS };
    await page.getByRole("button", { name: "重试" }).tap();
    await loaded(page, "#attached", 1);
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
