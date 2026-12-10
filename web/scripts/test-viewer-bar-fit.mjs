import assert from "node:assert/strict";
import { launchChrome, startWebServer } from "./dom-stage.mjs";

// 「查看」那一格的头带（web/src/files/ViewerBar.tsx）在任何宽度下都守住同一个不变量：
// 名字认得出、放大和关闭在框里点得到、头带不横向溢出；放不下的动作进「更多」而不是被裁掉。
//
// 两百来像素是右侧面板拖到最窄时内容区真实剩下的宽度（1024 宽窗口 × 30%，减去竖轨）。
// 文件那块用最挤的组合：一份网页（看源码 + 在浏览器中打开）、在一组里能翻、能切去看改动。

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
    return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
  });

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
        await page.getByTestId(id).getByRole("menuitem", { name: "放大" }).waitFor();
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
      await file.getByRole("menuitem", { name: "下一个" }).click();
      await file.locator(".file-viewer__title b", { hasText: "c.html" }).waitFor();
    }

    // 关闭真能点到。
    await page.getByTestId("diff").getByRole("button", { name: CLOSE.diff }).click();
    await page.getByTestId("diff").locator(".file-viewer").waitFor({ state: "detached" });
  }

  console.log("viewer bar fit: 200/260/420px 下名字认得出、放大关闭点得到、放不下的进「更多」");
} finally {
  await browser?.close();
  await web.close();
}
