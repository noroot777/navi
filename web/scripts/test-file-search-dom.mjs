import assert from "node:assert/strict";
import { launchChrome, startWebServer } from "./dom-stage.mjs";
import { waitUntil } from "./wait-until.mjs";

// 文件面板的搜索（files/FileSearch.tsx）。钉的是用户一路用下来会撞上的几件事：
// ① 两种搜法：默认搜文件名，`?` / 全角 `？` 开头搜内容，被忽略的跟着面板那颗开关走；
// ② 敲完立刻回车：等这一次的结果到了再开第一条，不能打开屏幕上还留着的上一批；
// ③ 点中内容里的一行，全文停在那一行（Markdown 也翻到源码）；
// ④ 去「查看」再回来，查询、结果和滚动位置都在；
// ⑤ 点中文件夹回到树里展开并定位它；方向键、Esc 走得通。

const web = await startWebServer();
const entry = (path, kind = "file") => ({
  name: path.split("/").at(-1), path, kind, size: 64, mtime: null, ignored: false, symlink: false,
});
const levels = {
  "": [entry("src", "dir"), entry("README.md")],
  src: [entry("src/deep", "dir"), entry("src/api.ts")],
  "src/deep": [entry("src/deep/inner.ts")],
};
const hit = (path, kind = "file") => {
  const at = path.lastIndexOf("/");
  return { path, name: path.slice(at + 1), dir: at < 0 ? "" : path.slice(0, at), kind };
};
const names = {
  api: [hit("src/api.ts"), hit("src/apiClient.ts")],
  readme: [hit("README.md")],
  deep: [hit("src/deep", "dir")],
  many: Array.from({ length: 80 }, (_, index) => hit(`many/file-${index}.ts`)),
};
const text = Array.from({ length: 400 }, (_, index) => `line ${index + 1}`).join("\n");

let browser;
try {
  browser = await launchChrome();
  const page = await browser.newPage({ viewport: { width: 900, height: 640 } });
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const searches = [];
  let hold = null;
  await page.route("**/api/tasks/**", async (route) => {
    const url = new URL(route.request().url());
    const query = Object.fromEntries(url.searchParams);
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (url.pathname.endsWith("/files")) {
      return json({
        root: { path: "/tmp/search", branch: "main", gitRepo: true, source: "session" },
        path: query.path,
        entries: levels[query.path] ?? [],
        truncated: false,
        git: { changes: [{ path: "src/apiClient.ts", origPath: null, kind: "modified", source: "unstaged" }], truncated: false, error: null },
      });
    }
    if (url.pathname.endsWith("/file-search")) {
      searches.push({ mode: "name", ...query });
      if (hold) await hold;
      return json({ root: null, mode: "search", hits: names[query.q] ?? [], truncated: false, more: query.q === "many" }).catch(() => undefined);
    }
    if (url.pathname.endsWith("/file-content-search")) {
      searches.push({ mode: "content", ...query });
      if (query.q === "坏了") return json({ error: "git 起不来" }, 500);
      const files = query.q === "needle"
        ? [
          { ...hit("src/api.ts"), matches: [{ line: 300, text: "const Needle = (needle)" }, { line: 12, text: "needle" }] },
          { ...hit("README.md"), matches: [{ line: 200, text: "needle" }] },
        ]
        : [];
      return json({ files, truncated: false });
    }
    if (url.pathname.endsWith("/file")) {
      return json({
        root: null,
        file: { ...hit(query.path), size: text.length, mtime: null, kind: "text", text, truncated: false, absPath: `/tmp/search/${query.path}` },
        pageUrl: null,
        pageNotice: null,
      });
    }
    return json({});
  });
  await page.goto(`${web.origin}/scripts/fixtures/file-search.html`);

  const input = page.getByRole("textbox", { name: "搜索文件" });
  const rows = page.locator("[data-search-row]");
  const opened = page.getByTestId("opened");
  const closeViewer = () => page.getByRole("button", { name: "关闭文件查看" }).click();
  const openedIs = (path) => opened.filter({ hasText: path }).waitFor();
  const lineVisible = (line) => waitUntil(() => page.evaluate((index) => {
    const body = document.querySelector(".file-viewer__body")?.getBoundingClientRect();
    const mark = document.querySelector(".file-viewer__line")?.getBoundingClientRect();
    const number = document.querySelector(".file-viewer__gutter")?.children[index - 1]?.getBoundingClientRect();
    return !!body && !!mark && !!number && Math.abs(mark.top - number.top) < 2
      && Math.abs(mark.height - number.height) < 2 && mark.top >= body.top && mark.bottom <= body.bottom;
  }, line), { message: `第 ${line} 行没有停在看得见的地方，或者底色没对上行号` });

  // ① 文件名
  await page.getByText("README.md", { exact: true }).waitFor();
  await input.fill("api");
  await rows.nth(1).waitFor();
  assert.deepEqual(await rows.locator(".file-tree__name").allInnerTexts(), ["api.ts", "apiClient.ts"]);
  assert.equal(await rows.nth(1).getAttribute("data-git-kind"), "modified", "结果行没有跟树一样的改动标识");
  assert.equal(await rows.first().locator("mark").innerText(), "api");
  assert.deepEqual(searches.at(-1), { mode: "name", q: "api", limit: "80", ignored: "0" });
  // 有改动的跟在树里点一样，开对比
  await rows.nth(1).click();
  await openedIs("diff:src/apiClient.ts");
  await page.getByRole("button", { name: "关闭对比" }).click();
  assert.equal(await input.inputValue(), "api", "回来时查询没了");

  // ② 敲完立刻回车，这时屏幕上还是上一批
  let release;
  hold = new Promise((resolve) => { release = resolve; });
  await rows.first().waitFor();
  await input.fill("readme");
  await input.press("Enter");
  await waitUntil(() => searches.at(-1).q === "readme");
  assert.equal(await opened.innerText(), "", "拿上一批的第一条顶了数");
  release();
  hold = null;
  await openedIs("README.md");
  await closeViewer();

  // ③ 搜内容，全角问号也认；点中的行要停在眼前
  await input.fill("？needle");
  await page.locator(".file-search__line").nth(2).waitFor();
  assert.deepEqual(searches.at(-1), { mode: "content", q: "needle", ignored: "0" });
  assert.deepEqual(await page.locator(".file-search__line").first().locator("mark").allInnerTexts(), ["Needle", "needle"]);
  await page.locator(".file-search__line").first().click();
  await openedIs("src/api.ts");
  await lineVisible(300);
  await closeViewer();
  await page.locator(".file-search__line").nth(2).click();
  await openedIs("README.md");
  await lineVisible(200);
  await closeViewer();
  assert.equal(await input.inputValue(), "？needle");

  // 没找到：名字搜不到能改搜内容，被忽略的能一起搜
  await input.fill("nothing");
  await page.getByText("没有找到“nothing”").waitFor();
  await page.getByRole("button", { name: "搜内容" }).click();
  assert.equal(await input.inputValue(), "?nothing");
  await waitUntil(() => searches.at(-1).mode === "content");
  await page.getByRole("button", { name: "包括被忽略的文件" }).click();
  await waitUntil(() => searches.at(-1).ignored === "1");
  await page.getByRole("button", { name: "隐藏被 .gitignore 忽略的文件" }).click();
  await input.fill("?坏了");
  await page.getByRole("alert").filter({ hasText: "git 起不来" }).waitFor();

  // ④ 滚动位置
  await input.fill("many");
  await rows.nth(79).waitFor();
  await page.getByText("没有列全，再多敲几个字").waitFor();
  await rows.nth(60).scrollIntoViewIfNeeded();
  const results = page.getByRole("region", { name: "搜索结果" });
  const before = await results.evaluate((node) => node.scrollTop);
  assert(before > 0);
  await rows.nth(60).click();
  await openedIs("many/file-60.ts");
  await closeViewer();
  await rows.nth(60).waitFor();
  assert.equal(await results.evaluate((node) => node.scrollTop), before, "回来时没停在原处");

  // ⑤ 键盘
  await input.fill("api");
  await rows.nth(1).waitFor();
  await waitUntil(async () => (await rows.count()) === 2);
  await input.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  assert.equal(await page.evaluate(() => document.activeElement.textContent.includes("apiClient.ts")), true);
  await page.keyboard.press("Escape");
  assert.equal(await input.evaluate((node) => node === document.activeElement), true);
  await input.press("Escape");
  assert.equal(await input.inputValue(), "");
  await page.locator('[data-path="src"]').waitFor();

  // 文件夹：回到树里，一路展开到它
  await input.fill("deep");
  await rows.first().waitFor();
  await input.press("Enter");
  const folder = page.locator('[data-path="src/deep"]');
  await folder.waitFor();
  assert.equal(await folder.getAttribute("aria-expanded"), "true");
  await page.locator('[data-path="src/deep/inner.ts"]').waitFor();
  await waitUntil(() => folder.evaluate((node) => node === document.activeElement), { message: "没有定位到那个文件夹" });
  assert.equal(await input.inputValue(), "");

  assert.deepEqual(pageErrors, []);
  console.log("file search: ok");
} finally {
  await browser?.close();
  await web.close();
}
