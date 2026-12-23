import assert from "node:assert/strict";
import { launchChrome, startWebServer } from "./dom-stage.mjs";
import { settlePage, waitUntil } from "./wait-until.mjs";

// 文件面板的搜索（files/FileSearch.tsx）。钉的是用户一路用下来会撞上的几件事：
// ① 两种搜法：默认搜文件名，`?` / 全角 `？` 开头搜内容，被忽略的跟着面板那颗开关走；
// ② 敲完立刻回车：等这一次的结果到了再开第一条，不能打开屏幕上还留着的上一批；
// ③ 点中内容里的一行，全文停在那一行（Markdown 也翻到源码）；
// ④ 去「查看」再回来，查询、结果和滚动位置都在；
// ⑤ 点中文件夹回到树里展开并定位它；方向键、Esc 走得通；
// ⑥ 那个文件夹其实已经没了：说一声就完，不留消不掉的报错，之后也不突然抢焦点；
// ⑦ 刷新要的是磁盘上此刻的样子；失败那次按下的回车不能留到刷新成功后才生效。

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
  gone: [hit("gone", "dir")],
  many: Array.from({ length: 80 }, (_, index) => hit(`many/file-${index}.ts`)),
};
// 第 300 行很长：命中在行尾时要横向滚过去看。
const text = Array.from({ length: 400 }, (_, index) => `line ${index + 1}${index === 299 ? " x".repeat(400) : ""}`).join("\n");

let browser;
try {
  browser = await launchChrome();
  const page = await browser.newPage({ viewport: { width: 900, height: 640 } });
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const searches = [];
  let hold = null;
  let failNames = false;
  const treeReads = [];
  await page.route("**/api/tasks/**", async (route) => {
    const url = new URL(route.request().url());
    const query = Object.fromEntries(url.searchParams);
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (url.pathname.endsWith("/files")) {
      treeReads.push(query.path);
      if (!levels[query.path]) return json({ error: "文件不存在" }, 404);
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
      if (failNames) return json({ error: "搜不了" }, 500);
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
  const covered = await page.evaluate(() => {
    const body = document.querySelector(".file-viewer__body");
    body.scrollLeft = body.scrollWidth;
    const mark = document.querySelector(".file-viewer__line").getBoundingClientRect();
    const box = body.getBoundingClientRect();
    return { scrolled: body.scrollLeft, left: mark.left <= box.left, right: mark.right >= box.left + body.clientWidth - 1 };
  });
  assert(covered.scrolled > 500, "这一行没长到要横向滚，下面的断言就没意义");
  assert(covered.left && covered.right, "横向滚到行尾，那一行的底色没了");
  // 开着文件时改了字号（另一个标签页里改的也会同步过来），底色还得在那一行上
  const setFontSize = (fontSize) => page.evaluate((size) => {
    const newValue = JSON.stringify({ fontSize: size });
    window.dispatchEvent(new StorageEvent("storage", { key: "navi.typography", newValue }));
  }, fontSize);
  const markOnLine = (line) => page.evaluate((index) => {
    const mark = document.querySelector(".file-viewer__line").getBoundingClientRect();
    const number = document.querySelector(".file-viewer__gutter").children[index - 1].getBoundingClientRect();
    return { off: Math.abs(mark.top - number.top), height: number.height };
  }, line);
  const factoryLine = await markOnLine(300);
  await setFontSize(18);
  await waitUntil(async () => (await markOnLine(300)).height > factoryLine.height * 1.2, { message: "字号没有变大" });
  await waitUntil(async () => (await markOnLine(300)).off < 2, { message: "改了字号，底色没跟到那一行" });
  await setFontSize(13);
  await waitUntil(async () => (await markOnLine(300)).off < 2, { message: "字号改回来，底色没跟回那一行" });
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

  // ⑥ 搜得到、其实已经没了的文件夹
  await input.fill("gone");
  await page.locator("[data-search-row]", { hasText: "gone" }).click();
  await page.getByTestId("toast").filter({ hasText: "文件树里没有找到 gone" }).waitFor();
  assert.equal(await page.getByRole("alert").count(), 0, "留下了一条报错");
  // 之后它又出现了：不许再去读它、不许把焦点抢过去
  treeReads.length = 0;
  levels[""].push(entry("gone", "dir"));
  levels.gone = [];
  await input.focus();
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.locator('[data-path="gone"]').waitFor();
  await settlePage(page);
  assert.equal(treeReads.includes("gone"), false, "收起来的文件夹还在被反复读取");
  assert.equal(await input.evaluate((node) => node === document.activeElement), true, "焦点被早就放弃的定位抢走了");

  // ⑦ 刷新
  await input.fill("brandnew");
  await page.getByText("没有找到“brandnew”").waitFor();
  assert.equal(searches.at(-1).refresh, undefined, "平时打字不该让服务端每次重扫");
  names.brandnew = [hit("brandnew.ts")];
  await page.getByRole("button", { name: "重新读取文件列表" }).click();
  await rows.first().waitFor();
  assert.equal(searches.at(-1).refresh, "1");
  failNames = true;
  await input.fill("readme");
  await input.press("Enter");
  await page.getByRole("alert").filter({ hasText: "搜不了" }).waitFor();
  failNames = false;
  await page.getByRole("button", { name: "重新读取文件列表" }).click();
  await rows.first().waitFor();
  await settlePage(page);
  assert.equal(await opened.innerText(), "", "刷新成功后自己打开了一个文件");

  assert.deepEqual(pageErrors, []);
  console.log("file search: ok");
} finally {
  await browser?.close();
  await web.close();
}
