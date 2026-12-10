import assert from "node:assert/strict";
import { launchChrome, startWebServer } from "./dom-stage.mjs";

// 「查看」那一格的头带（web/src/files/ViewerBar.tsx）在任何宽度下都守住同一个不变量：
// 名字认得出、放大和关闭在框里点得到、头带不横向溢出；放不下的动作进「更多」而不是被裁掉。
//
// 两百来像素是右侧面板拖到最窄时内容区真实剩下的宽度（1024 宽窗口 × 30%，减去竖轨）。
// 文件那块用最挤的组合：一份网页（看源码 + 在浏览器中打开）、在一组里能翻、能切去看改动。
//
// 键盘也一样：菜单挂在 body 上、不紧跟在键后面，打开后焦点要直接进第一项，↑↓ 在项之间走，
// Tab 收起并回到键上——不能一 Tab 跳到页面后面的「关闭」去。
//
// 收进去的东西要够得着：「更多」菜单 portal 到 body、按视口定位——查看区很矮、面板很窄时
// 它不被容器削掉，装不下就限高自己滚，最底下的「删除」照样点得到。拖宽面板时收纳结果只往
// 一个方向变，不在两种结果之间来回跳。

const web = await startWebServer();

const DIFF_TEXT = [
  "diff --git a/src/a-rather-long-file-name.ts b/src/a-rather-long-file-name.ts",
  "--- a/src/a-rather-long-file-name.ts",
  "+++ b/src/a-rather-long-file-name.ts",
  "@@ -1,2 +1,2 @@",
  " const keep = 0;",
  "-export const value = 1;",
  "+export const value = 2;",
  "",
].join("\n");

let browser;
try {
  browser = await launchChrome();
  const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
  await page.route("**/api/tasks/**", async (route) => {
    const url = new URL(route.request().url());
    const json = (body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    const path = url.searchParams.get("path");
    if (url.pathname.endsWith("/file/overview")) {
      return json({
        root: null,
        target: { path, name: path.split("/").at(-1), kind: "dir", size: 0, mtime: "2026-09-15T00:00:00.000Z", absPath: `/tmp/fit/${path}`, symlink: false },
        stats: { files: 2, dirs: 0, bytes: 128, truncated: false },
        entries: [],
        git: { repo: true, tracked: 2, dirty: 0, untracked: 0, untrackedSamples: [], error: null },
        trash: { available: true, label: "废纸篓", reason: null },
        readOnly: null,
        busy: { running: false, reason: null },
      });
    }
    if (url.pathname.endsWith("/scm/diff")) {
      return json({ path, origPath: null, source: "unstaged", diff: DIFF_TEXT, truncated: false, limitBytes: 256 * 1024, binary: false });
    }
    if (url.pathname.endsWith("/file")) {
      return json({
        root: null,
        pageUrl: "about:blank",
        pageNotice: null,
        file: {
          path,
          name: path.split("/").at(-1),
          size: 32,
          mtime: "2026-09-15T00:00:00.000Z",
          kind: "text",
          text: "<!doctype html><p>hi</p>",
          truncated: false,
          absPath: `/tmp/fit/${path}`,
          mime: "text/html",
        },
      });
    }
    if (url.pathname.endsWith("/file/openers")) {
      return json({
        platform: "darwin",
        canReveal: true,
        note: null,
        apps: [{ id: "/Applications/TextEdit.app", name: "TextEdit", detail: "com.apple.TextEdit", match: "type", isDefault: true }],
      });
    }
    return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
  });
  await page.route("**/api/ides**", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ platform: "darwin", note: null, ides: [{ id: "cursor", name: "Cursor", detail: "/Applications/Cursor.app" }] }),
  }));

  const CLOSE = { file: "关闭文件查看", diff: "关闭 diff 查看", folder: "关闭文件夹详情" };
  const NAME = { file: "index.html", diff: "a-rather-long-file-name.ts", folder: "src" };

  const geometry = (id) => page.evaluate(({ id, close }) => {
    const box = document.querySelector(`[data-testid=${id}]`);
    const bar = box.querySelector(".file-viewer__bar");
    const title = bar.querySelector(".file-viewer__title b");
    const panel = box.getBoundingClientRect();
    const keys = [...bar.querySelectorAll("button")].map((button) => {
      const rect = button.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return { label: button.getAttribute("aria-label") ?? button.textContent, left: rect.left, right: rect.right, hit: !!hit && button.contains(hit) };
    });
    return {
      panelLeft: panel.left,
      panelRight: panel.right,
      barScroll: bar.scrollWidth,
      barClient: bar.clientWidth,
      titleWidth: title.getBoundingClientRect().width,
      keys,
      closeLabel: close,
    };
  }, { id, close: CLOSE[id] });

  for (const width of [200, 260, 420]) {
    await page.goto(`${web.origin}/scripts/fixtures/viewer-bar-fit.html?width=${width}`);
    await page.getByTestId("file").locator(".file-viewer__title b", { hasText: "index.html" }).waitFor();
    await page.getByTestId("diff").locator(".scm-diff__counts").waitFor();
    await page.getByTestId("folder").locator(".file-viewer__title small", { hasText: "2 个文件" }).waitFor();
    await page.screenshot({ path: `/tmp/navi-viewer-bar-fit-${width}.png` });

    for (const id of ["file", "diff", "folder"]) {
      const g = await geometry(id);
      const where = `${id} @ ${width}px`;
      assert.ok(g.barScroll <= g.barClient + 0.5, `${where}：头带横向溢出 ${g.barScroll} > ${g.barClient}`);
      // 名字至少要认得出前几个字（ViewerBar 给它留 72px；省略号也算在里头）。
      assert.ok(g.titleWidth >= 56, `${where}：名字被挤到 ${g.titleWidth.toFixed(1)}px，认不出是哪一份`);
      for (const key of g.keys) {
        assert.ok(key.left >= g.panelLeft - 0.5 && key.right <= g.panelRight + 0.5, `${where}：「${key.label}」跑到框外了`);
        assert.ok(key.hit, `${where}：「${key.label}」被盖住、点不到`);
      }
      const labels = g.keys.map((key) => key.label);
      assert.ok(labels.includes(g.closeLabel), `${where}：关闭键不见了`);
      // diff 没有常驻菜单，只有真收了东西才出「更多」；另两种一直有。
      if (id !== "diff" || width === 200) assert.ok(labels.includes("更多"), `${where}：放不下的动作没有去处`);
      // 放大排在收纳顺序的最前：不在外面就得在「更多」里。
      if (!labels.includes("放大")) {
        await page.getByTestId(id).getByRole("button", { name: "更多", exact: true }).click();
        await page.getByRole("menuitem", { name: "放大" }).waitFor();
        await page.keyboard.press("Escape");
      }
      if (width === 420) assert.ok(labels.includes("放大"), `${where}：宽度够时放大该摆在外面`);
      assert.equal(await page.getByTestId(id).locator(".file-viewer__title b").innerText().then((text) => text.includes(NAME[id])), true);
    }

    // 收进去的动作在「更多」里一样能用：最窄时翻页收进去了，从菜单里翻到下一份。
    const file = page.getByTestId("file");
    const reelInline = await file.locator(".file-viewer__reel").count();
    if (width === 200) assert.equal(reelInline, 0, "200px 下翻页组该收进「更多」");
    if (width === 420) {
      assert.equal(reelInline, 1, "420px 下翻页组该摆在名字后面");
      assert.equal(await file.getByRole("button", { name: "在浏览器中打开" }).count(), 1, "420px 下动作该都摆得开");
    }
    if (!reelInline) {
      await file.getByRole("button", { name: "更多", exact: true }).click();
      await page.getByRole("menuitem", { name: "下一个" }).click();
      await file.locator(".file-viewer__title b", { hasText: "c.html" }).waitFor();
    }

    // 关闭真能点到。
    await page.getByTestId("diff").getByRole("button", { name: CLOSE.diff }).click();
    await page.getByTestId("diff").locator(".file-viewer").waitFor({ state: "detached" });
  }

  // 菜单的每一项都够得着：窄（200px 的框，左边就是视口边）且矮（视口只剩 300px 高）。
  const reachable = async (where) => {
    const menu = page.getByRole("menu", { name: "更多" });
    await menu.waitFor();
    const box = await menu.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, vw: innerWidth, vh: innerHeight };
    });
    assert.ok(box.left >= 0 && box.right <= box.vw && box.top >= 0 && box.bottom <= box.vh, `${where}：菜单伸出了视口 ${JSON.stringify(box)}`);
    const items = menu.getByRole("menuitem");
    const count = await items.count();
    for (let index = 0; index < count; index += 1) {
      const item = items.nth(index);
      await item.scrollIntoViewIfNeeded();
      const hit = await item.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const at = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return !!at && element.contains(at);
      });
      assert.ok(hit, `${where}：「${await item.innerText()}」点不到`);
    }
    return count;
  };
  await page.setViewportSize({ width: 1024, height: 300 });
  await page.goto(`${web.origin}/scripts/fixtures/viewer-bar-fit.html?width=200`);
  const file = page.getByTestId("file");
  await file.locator(".file-viewer__title b", { hasText: "index.html" }).waitFor();
  await file.getByRole("button", { name: "更多", exact: true }).click();
  const total = await reachable("矮视口里的文件菜单");
  assert.ok(total >= 7, `收进去的动作没进菜单：只有 ${total} 项`);
  const scrolls = await page.getByRole("menu", { name: "更多" }).evaluate((element) => element.scrollHeight > element.clientHeight);
  assert.ok(scrolls, "这么矮的视口里菜单该限高、自己滚");
  await page.screenshot({ path: "/tmp/navi-viewer-bar-fit-short-menu.png" });
  // 最底下那一项真能用：点「删除文件」开出确认框。
  await page.getByRole("menuitem", { name: "删除文件" }).click();
  await page.getByRole("dialog").waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "detached" });

  // 拖宽面板：放大一旦摆出来就不再收回去，不随每一像素来回跳。
  await page.setViewportSize({ width: 1024, height: 768 });
  const zoomShown = [];
  for (let width = 200; width <= 300; width += 1) {
    await file.evaluate((element, next) => { element.style.width = `${next}px`; }, width);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    zoomShown.push(await file.locator(".file-viewer__bar").getByRole("button", { name: "放大", exact: true }).count() > 0);
  }
  const flips = zoomShown.filter((shown, index) => index > 0 && shown !== zoomShown[index - 1]).length;
  assert.ok(flips <= 1, `拖宽 200→300px 时放大键进进出出了 ${flips} 次：${zoomShown.map(Number).join("")}`);
  assert.equal(zoomShown.at(-1), true, "300px 时放大该摆在外面");

  // 键盘：三个会弹菜单的键都按同一套走。
  await page.goto(`${web.origin}/scripts/fixtures/viewer-bar-fit.html?width=420`);
  await page.getByTestId("file").locator(".file-viewer__title b", { hasText: "index.html" }).waitFor();
  await page.getByTestId("folder").locator(".file-viewer__title small", { hasText: "2 个文件" }).waitFor();
  const focused = () => page.evaluate(() => {
    const active = document.activeElement;
    const menu = active?.closest("[role=menu]");
    const items = menu ? [...menu.querySelectorAll("[role=menuitem]:not(:disabled)")] : [];
    return { role: active?.getAttribute("role") ?? null, index: items.indexOf(active), count: items.length, label: active?.getAttribute("aria-label") ?? null };
  });
  for (const [box, name, item] of [["file", "更多", "在文件夹中查看"], ["file", "打开方式", "TextEdit"], ["folder", "用 IDE 打开", "Cursor"]]) {
    const trigger = page.getByTestId(box).getByRole("button", { name, exact: true });
    await trigger.focus();
    await page.keyboard.press("Enter");
    await page.getByRole("menuitem", { name: item }).first().waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "menuitem");
    assert.deepEqual(await focused().then(({ role, index }) => ({ role, index })), { role: "menuitem", index: 0 }, `「${name}」键盘打开后焦点该在第一项`);
    await page.keyboard.press("ArrowDown");
    assert.equal((await focused()).index, 1, `「${name}」菜单里 ↓ 该走到第二项`);
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    const wrapped = await focused();
    assert.equal(wrapped.index, wrapped.count - 1, `「${name}」菜单里 ↑ 到头该绕到末尾`);
    await page.keyboard.press("Tab");
    await page.locator("[role=menu]").waitFor({ state: "detached" });
    assert.equal((await focused()).label, name, `「${name}」Tab 该收起菜单、焦点回到键上，而不是跳去别的按钮`);
  }

  console.log("viewer bar fit: 200/260/420px 下名字认得出、放大关闭点得到、放不下的进「更多」；菜单在矮窄处每项都够得着；拖宽不抖；键盘进得去出得来");
} finally {
  await browser?.close();
  await web.close();
}
