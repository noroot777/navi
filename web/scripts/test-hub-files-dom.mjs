// 经 Hub 打开时怎么看任务目录里的文件（docs/hub-routes.md），真浏览器、手机宽度、真 AuthGate，接口打桩：
//   · 正文里提到的文件点得开；工作区外的本机文件只留字，不画成点了没用的链接；
//   · 在那台电脑屏幕上打开东西的入口（打开方式、在文件夹中查看、用 IDE 打开、在文件管理器中打开）置灰，点了说为什么，
//     不去问那几条接口；「在浏览器中打开」「用本机应用打开」原位换成新标签页和下载；
//   · 网页和 PDF 能在新标签页占满整屏看，看不了的文件给下载，地址都带机器编号；
//   · 直接开在本机上：原来的入口一颗不少，都点得动。
//
// 跑法：npm -w web run test:hub-files-dom
import assert from "node:assert/strict";
import { launchChrome, startWebServer } from "./dom-stage.mjs";

const MACHINE = "aaaa1111";
const ROOTS = { uploads: "/Users/someone/data/uploads", runs: ["/Users/someone/data/runs"] };
const FIXTURE = "/scripts/fixtures/hub-files.html";
const AT = "2026-12-23T00:00:00.000Z";
const ROOT = { path: "/tmp/w", branch: "main", gitRepo: true, source: "session" };
const FILES = {
  "docs/plan.md": { kind: "text", text: "# 方案\n\n[成片](/Users/someone/Movies/demo.mov)、[外面的笔记](/Users/someone/notes/outside.md)、[外面的图](/Users/someone/notes/outside.png)\n\n[手册](guide.pdf)" },
  "docs/guide.pdf": { kind: "pdf", text: null },
  "docs/周报.docx": { kind: "binary", text: null },
  "docs/big.txt": { kind: "text", text: "开头", truncated: true },
  "site/index.html": { kind: "text", text: "<p>页面</p>", pageUrl: "/api/tasks/T1/page/tok/site/index.html", pageNotice: "多半只是个空壳。" },
};
const ON_COMPUTER = /打开方式|在文件夹中查看|在浏览器中打开|IDE|本机应用|文件管理器/;
const WHY = "经 Hub 打开时用不了，要在那台电脑上点";
const SCREEN_ONLY = /\/file\/(?:openers|open|reveal|open-in-ide)$|\/api\/ides$|\/api\/open-local$|\/runtime\/computer\/activate$/;

const web = await startWebServer();
let browser;
try {
  browser = await launchChrome();

  const open = async ({ viaHub }) => {
    const stage = { refused: [], hold: null };
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    await context.route("**/api/**", async (route) => {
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
      if (SCREEN_ONLY.test(url.pathname)) {
        stage.refused.push(url.pathname);
        return viaHub ? json(403, { error: "经 Hub 访问时不提供" }) : json(200, { apps: [], ides: [], openers: [] });
      }
      const path = url.searchParams.get("path") ?? "";
      if (url.pathname === "/api/resource-roots") return json(200, ROOTS);
      if (url.pathname.endsWith("/file/locate")) {
        const { paths } = route.request().postDataJSON();
        return json(200, { entries: Object.fromEntries(paths.map((one) => {
          const clean = one.replace(/\/$/, "").replace("/tmp/w/", "");
          return [one, FILES[clean] ? { path: clean, kind: "file" } : clean === "docs" ? { path: "docs", kind: "dir" } : null];
        })) });
      }
      if (url.pathname.endsWith("/file/raw")) {
        return route.fulfill({ status: 200, contentType: "application/octet-stream", body: "bytes" });
      }
      if (url.pathname.includes("/page/")) return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: "<p>整屏的页面</p>" });
      if (url.pathname.endsWith("/file/overview")) {
        return json(200, {
          root: ROOT, target: { path, name: "docs", kind: "dir", size: 0, mtime: AT, absPath: `/tmp/w/${path}`, symlink: false },
          stats: { files: 4, dirs: 0, bytes: 128, truncated: false }, entries: [],
          git: { repo: true, tracked: 4, dirty: 0, untracked: 0, untrackedSamples: [], error: null },
          trash: { available: true, label: "废纸篓", reason: null }, readOnly: null, busy: { running: false, reason: null },
        });
      }
      if (url.pathname.endsWith("/files")) return json(200, { root: ROOT, path: "", entries: [], truncated: false, git: { changes: [], truncated: false, error: null } });
      if (url.pathname.endsWith("/artifacts")) {
        const artifact = { path: "docs/周报.docx", name: "周报.docx", dir: "docs", kind: "doc", size: 2048, mtime: AT, origin: "committed", confidence: "exact" };
        return json(200, { root: ROOT, artifacts: [artifact], truncated: false, since: AT, scope: "worktree", incomplete: [], error: null });
      }
      if (url.pathname.endsWith("/file") && FILES[path]) {
        await stage.hold;
        const { pageUrl = null, pageNotice = null, ...file } = FILES[path];
        return json(200, { root: ROOT, pageUrl, pageNotice, file: { path, name: path.split("/").pop(), size: 32, mtime: AT, truncated: false, absPath: `/tmp/w/${path}`, ...file } });
      }
      return json(404, { error: "没有打桩" });
    });
    const page = await context.newPage();
    await page.goto(`${web.origin}${FIXTURE}${viaHub ? `?machine=${MACHINE}` : ""}`);
    await page.locator("#message code.task-file-link").first().waitFor();

    const viewer = page.locator("#viewer");
    /** 点正文里的那一处，等查看器摊出它。 */
    const show = async (text, name) => {
      await page.locator("#message").getByText(text, { exact: true }).tap();
      await viewer.locator(".file-viewer__title b", { hasText: name }).waitFor();
      await viewer.locator(".file-viewer__state").waitFor({ state: "detached" });
    };
    /** 一块里摆出来的全部按钮，连同「更多」里收着的；置灰的名字前带「灰:」。 */
    const controls = async (box) => {
      const read = (keys) => keys.map((key) => {
        const grey = key.getAttribute("aria-disabled") === "true" && Number(getComputedStyle(key).opacity) < 0.6;
        return `${grey ? "灰:" : ""}${key.getAttribute("aria-label") ?? key.textContent.trim()}`;
      });
      const labels = await box.locator("button").evaluateAll(read);
      const more = box.getByRole("button", { name: "更多", exact: true });
      if (await more.count()) {
        await more.tap();
        await page.getByRole("menuitem").first().waitFor();
        labels.push(...await page.getByRole("menuitem").evaluateAll(read));
        await page.keyboard.press("Escape");
        await page.getByRole("menuitem").first().waitFor({ state: "detached" });
      }
      return labels;
    };
    /** 照手指点那个位置：灰着的键 playwright 的 tap 会一直等它变可用。 */
    const touch = async (key) => {
      const box = await key.boundingBox();
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    };
    /** 点查看器上的一颗：放不下时它收在「更多」里。 */
    const press = async (name) => {
      const inline = viewer.getByRole("button", { name, exact: true });
      if (await inline.count()) return touch(inline);
      await viewer.getByRole("button", { name: "更多", exact: true }).tap();
      const item = page.getByRole("menuitem", { name, exact: true });
      await item.waitFor();
      await touch(item);
    };
    return { stage, page, context, viewer, show, controls, press, touch };
  };

  {
    const { stage, page, context, viewer, show, controls, press, touch } = await open({ viaHub: true });
    /** 只在那台电脑屏幕上有用的入口恰好是这几颗，全都灰着。 */
    const greyed = async (box, where, expected) => {
      const labels = await controls(box);
      assert.deepEqual(labels.filter((label) => ON_COMPUTER.test(label)), expected.map((label) => `灰:${label}`), where);
      return labels;
    };
    /** 点了只说为什么。 */
    const explains = async (act) => {
      await page.locator("#notice").evaluate((node) => { node.textContent = ""; });
      await act();
      await page.waitForFunction((why) => document.querySelector("#notice").textContent === why, WHY);
    };
    const FILE_KEYS = ["打开方式", "在文件夹中查看"];
    // 下载由浏览器自己去取，不经过打桩：这里认地址，取回来的名字和字节由 server 的 test:task-file-raw、test:hub-local 管。
    const saved = async (act, path) => {
      const [download] = await Promise.all([page.waitForEvent("download"), act()]);
      const url = new URL(download.url());
      assert.equal(url.pathname, "/api/tasks/T1/file/raw");
      assert.deepEqual(Object.fromEntries(url.searchParams), { path, download: "1", machine: MACHINE });
      assert.equal(new URL(page.url()).pathname, FIXTURE, "不离开当前页");
    };

    await show("docs/plan.md", "plan.md");
    await viewer.getByRole("heading", { name: "方案" }).waitFor();
    await page.waitForFunction(() => document.querySelectorAll(".file-viewer__doc a").length === 1);
    assert.equal(await viewer.locator(".file-viewer__doc a").innerText(), "手册", "同目录下的照样点得开");
    assert.match(await viewer.locator(".file-viewer__doc").innerText(), /成片、外面的笔记、外面的图/, "文档里的也一样：留字，不画成链接，.md 和图片也不例外");
    assert.ok((await greyed(viewer, "Markdown", FILE_KEYS)).includes("下载"));
    await explains(() => press("打开方式"));
    assert.equal(await page.getByRole("menu").count(), 0, "灰着的「打开方式」不弹菜单");
    await explains(() => press("在文件夹中查看"));
    await saved(() => press("下载"), "docs/plan.md");

    await show("周报", "周报.docx");
    await greyed(viewer, "Word", FILE_KEYS);
    assert.doesNotMatch(await viewer.innerText(), ON_COMPUTER);
    await saved(() => viewer.locator(".file-viewer__placeholder").getByRole("button", { name: "下载" }).tap(), "docs/周报.docx");

    await show("日志", "big.txt");
    assert.doesNotMatch(await viewer.innerText(), ON_COMPUTER);
    await saved(() => viewer.getByRole("button", { name: "下载全文" }).tap(), "docs/big.txt");

    await show("首页", "index.html");
    assert.ok((await greyed(viewer, "网页", FILE_KEYS)).includes("在新标签页打开"));
    assert.equal(await viewer.getByRole("button", { name: "在新标签页打开" }).count(), 1, "手机宽度下整屏看摆在外面");
    await viewer.getByText("完整效果要在那台电脑上看").waitFor();
    const [tab] = await Promise.all([context.waitForEvent("page"), press("在新标签页打开")]);
    await tab.getByText("整屏的页面").waitFor();
    assert.equal(new URL(tab.url()).pathname, "/api/tasks/T1/page/tok/site/index.html");
    assert.equal(new URL(tab.url()).searchParams.get("machine"), MACHINE);
    await tab.close();

    // 下一份还没取回来的那一会儿，手里是上一份的地址：不能拿它给「在新标签页打开」。
    let release;
    stage.hold = new Promise((resolve) => { release = resolve; });
    await page.locator("#message").getByText("手册", { exact: true }).tap();
    await viewer.getByRole("button", { name: "在新标签页打开" }).waitFor({ state: "detached" });
    assert.equal(await viewer.getByText("完整效果要在那台电脑上看").count(), 0);
    stage.hold = null;
    release();
    await show("手册", "guide.pdf");
    assert.ok((await greyed(viewer, "PDF", FILE_KEYS)).includes("在新标签页打开"));

    await show("docs/", "docs");
    await greyed(viewer, "文件夹", ["用 IDE 打开", "在文件夹中查看"]);
    await explains(() => press("用 IDE 打开"));
    await explains(() => press("在文件夹中查看"));

    const side = page.locator("#side");
    await side.getByText("周报.docx").waitFor();
    assert.ok((await greyed(side, "生成物", [])).includes("下载 周报.docx"));
    await saved(() => side.getByRole("button", { name: "下载 周报.docx" }).tap(), "docs/周报.docx");
    const size = await side.locator(".artifacts__file .insp-meta").boundingBox();
    const key = await side.getByRole("button", { name: "下载 周报.docx" }).boundingBox();
    assert.ok(size.x + size.width <= key.x, "触屏上下载键和文件大小不叠在一起");
    await side.getByRole("button", { name: "换一格" }).tap();
    await side.getByRole("button", { name: "重新读取文件列表" }).waitFor();
    const TREE_KEYS = ["在文件管理器中打开工作目录", "用编程 IDE 打开这个文件夹"];
    await side.locator(".file-tree__where small", { hasText: "/tmp/w" }).waitFor();
    await greyed(side, "文件树", TREE_KEYS);
    for (const name of TREE_KEYS) {
      await explains(() => touch(side.getByRole("button", { name })));
      await side.getByRole("button", { name }).hover({ force: true });
      await page.locator('[role="tooltip"]', { hasText: WHY }).waitFor();
      await page.mouse.move(0, 0);
      await page.locator('[role="tooltip"]').waitFor({ state: "detached" });
    }

    assert.equal(await page.locator("#message a", { hasText: /成片|外面/ }).count(), 0, "工作区外的本机文件不画成链接");
    assert.match(await page.locator("#message").innerText(), /成片在 成片，记录在 外面的笔记/);
    assert.deepEqual(await page.locator("#discussion a").allInnerTexts(), ["那份方案"], "讨论里也一样：工作区里的点得开，外面的只留字");
    assert.match(await page.locator("#discussion").innerText(), /外面的笔记、外面的表/);
    await page.getByRole("button", { name: "看电脑操作" }).tap();
    const target = page.locator("#computer").getByRole("button", { name: "切到正在操作的应用" });
    assert.equal(await target.getAttribute("aria-disabled"), "true");
    await touch(target);
    await page.locator("#computer").getByText(WHY).waitFor();

    assert.deepEqual(stage.refused, [], "经 Hub 不提供的接口一次都没去问");
    await context.close();
  }

  {
    const { page, context, viewer, show, controls } = await open({ viaHub: false });
    const has = async (box, ...labels) => {
      const all = await controls(box);
      assert.deepEqual(all.filter((one) => one.startsWith("灰:")), [], "直接打开时没有一颗是灰的");
      for (const label of labels) assert.ok(all.some((one) => one.includes(label)), `直接打开时「${label}」还在：${all}`);
      return all;
    };
    await show("首页", "index.html");
    assert.ok(!(await has(viewer, "打开方式", "在文件夹中查看", "在浏览器中打开", "下载")).includes("在新标签页打开"));
    await show("docs/", "docs");
    await has(viewer, "IDE", "在文件夹中查看");
    const side = page.locator("#side");
    await side.getByText("周报.docx").waitFor();
    await has(side, "用本机应用打开");
    await side.getByRole("button", { name: "换一格" }).tap();
    await side.getByRole("button", { name: "重新读取文件列表" }).waitFor();
    await has(side, "在文件管理器中打开工作目录", "IDE");
    assert.equal(await page.locator("#message a", { hasText: /成片|外面/ }).count(), 2);
    await show("docs/plan.md", "plan.md");
    const asked = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/open-local");
    await viewer.getByRole("link", { name: "外面的笔记" }).tap();
    assert.match((await asked).url() + ((await asked).postData() ?? ""), /outside\.md/, "直接打开时，文档里工作区外的 .md 交给本机应用打开");
    await context.close();
  }
  console.log("✓ hub-files-dom");
} finally {
  await browser?.close();
  await web.close();
}
