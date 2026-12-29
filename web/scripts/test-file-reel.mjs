import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { launchChrome, startWebServer } from "./dom-stage.mjs";
import { settlePage } from "./wait-until.mjs";

// 生成物点开之后能一张接一张地翻（左右方向键 + 顶栏那两颗按钮）。
//
// 钉的是四条别处看不出来的：
// ① 翻的那一串是**点开那一刻的那一组**——图片跟图片翻，翻到头绕回去，不会窜到网页组里；
// ② 文件树/文件夹那一层是混着的，给出去的那一串只留同类：看图时按右箭头翻出一份 .txt，
//    键在那儿又不接管，人就被晾在半路（2026-09-28 审查打回的就是这条）；
// ③ 方向键只在图片上接管：文本/网页那一屏横向滚得动，抢了键就等于把人家的滚动掰坏了，
//    所以那儿只留按钮；在输入框里打字更不许翻；
// ④ 一组只有一个的时候整组控件都不出现（「1 / 1」和两颗点不动的箭头是噪音）。
//
// 顺带钉生成物面板自己的版式：说明跟着名字、同名的分得清、变过和没了的如实标、只给程序认的那段地址不露出来、空的时候去哪找。

const root = fileURLToPath(new URL("..", import.meta.url));
const web = await startWebServer();

// 1×1 透明 png：<img> 得真能加载出来，坏图会退成 alt 文本，看不出翻没翻。
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

/** 地址跟真的一样，前面带着「谁交的、哪一份」；`by` 是哪个成员。 */
const artifact = (path, kind, extra = {}, by = "task-1") => ({
  path: `.navi-delivered/${by}.key${path.length}/${path}`,
  name: path.split("/").at(-1),
  dir: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "",
  kind,
  size: 2048,
  mtime: "2026-09-28T02:00:00.000Z",
  ...extra,
});

/** 成员那份方案是另存下来的：写到的本机文件各是存下的哪一份，服务端给了表；表里没有的就是没存。 */
const SAVED = {
  href: { "样机.html": ".workspace/docs/样机.html", "/r/page.html": ".disk/r/page.html", "file:///r/page.html": ".disk/r/page.html", "a.png": ".workspace/docs/a.png" },
  code: { "docs/c d.html": ".workspace/docs/c d.html", "样机.html": ".workspace/样机.html", "a.png": ".workspace/a.png" },
};
const SAVED_DOC = [
  "member-1 的这一份，[看样机](样机.html)，[绝对的](/r/page.html)，[地址的](file:///r/page.html)，`docs/c d.html`，`样机.html`，`a.png`，![图](a.png)，[站外](https://example.com/x)。",
  "没存的：[甲](/r/gone.html)，[乙](file:///r/gone.html)，[丙](~/gone.pdf)，[丁](/r/.worktrees/task-1/gone.html)，[戊](/Users/x/gone.html)，[己][ref]，[庚](http://localhost:4317/api/open-local?path=/r/gone.html)，`src/a.ts`，![没存的图](/r/gone.png)，![没存的片](gone.mp4)。",
  "[ref]: C:/gone.html",
].join("\n\n");

let artifacts = [
  artifact("shots/one.png", "image"),
  artifact("shots/two.png", "image"),
  artifact("shots/three.png", "image"),
  // 没了的只剩名字，不进翻页那一串。
  artifact("shots/lost.png", "image", { size: null, mtime: null, state: "missing" }),
  artifact("pages/first.html", "page", { note: "首页改版的样机" }),
  artifact("pages/second.html", "page", { state: "changed", kept: true }),
  artifact("pages/half.html", "page", { kept: true, partial: true }),
  artifact("clips/only.mp4", "video", { note: "成片，横屏" }),
  artifact("clips/抖音/配音.mp3", "audio"),
  artifact("clips/小红书/配音.mp3", "audio"),
  // 团队里两个人在各自的工作目录交了同一个路径：是两份不同的文件。
  artifact("docs/方案.md", "doc"),
  artifact("docs/方案.md", "doc", { by: "写方案的成员" }, "member-1"),
];

// 文件树那一层：图片和文本混着摆，正是审查里翻出类别的那种目录。
const entry = (path) => ({
  name: path.split("/").at(-1),
  path,
  kind: "file",
  size: 64,
  mtime: "2026-09-28T02:00:00.000Z",
  ignored: false,
  symlink: false,
});

const listing = {
  root: { path: "/tmp/file-reel", branch: "feature/reel", gitRepo: true, source: "session" },
  path: "",
  entries: [entry("keep.png"), entry("notes.txt"), entry("other.png"), entry("readme.md")],
  truncated: false,
  git: { changes: [], truncated: false, error: null },
};

let browser;
try {
  browser = await launchChrome();
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  await page.route("**/api/tasks/**", async (route) => {
    const url = new URL(route.request().url());
    const json = (body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    if (url.pathname.endsWith("/artifacts")) {
      return json({ artifacts });
    }
    if (url.pathname.endsWith("/files")) return json(listing);
    if (url.pathname.endsWith("/file/locate")) {
      const { paths } = route.request().postDataJSON();
      return json({ entries: Object.fromEntries(paths.map((path) => [path, { path, kind: "file" }])) });
    }
    if (url.pathname.endsWith("/file/raw")) {
      return route.fulfill({ status: 200, contentType: "image/png", body: PNG });
    }
    if (url.pathname.endsWith("/file")) {
      const path = url.searchParams.get("path");
      const image = path.endsWith(".png");
      return json({
        root: null,
        pageUrl: null,
        pageNotice: null,
        file: {
          path,
          name: path.split("/").at(-1),
          size: 2048,
          mtime: "2026-09-28T02:00:00.000Z",
          kind: image ? "image" : "text",
          ...(path.includes("/member-1.") ? { links: Object.fromEntries(Object.entries(SAVED).map(([table, rows]) => [table, Object.fromEntries(Object.entries(rows).map(([written, rel]) => [written, path.replace("docs/方案.md", rel)]))])) } : {}),
          text: image ? null : path.includes("/member-1.") && path.endsWith("方案.md") ? SAVED_DOC : path.endsWith("方案.md") ? `${path.split("/")[1].split(".")[0]} 的这一份，[看样机](样机.html)，[出不去](../../../../秘密.md)，写在 \`src/a.ts\`` : `<!doctype html><!-- ${path} -->`,
          truncated: false,
          absPath: `/tmp/file-reel/${path}`,
          mime: image ? "image/png" : "text/html",
        },
      });
    }
    return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
  });

  await page.goto(`${web.origin}/scripts/fixtures/file-reel.html`);

  const card = (name) => page.locator(".artifacts__card").filter({ hasText: name }).first();
  const title = page.locator(".file-viewer__title b");
  const counter = page.locator(".file-viewer__reel small");
  const shownPath = async () => title.textContent();

  await card("one.png").waitFor();

  // 生成物面板的版式：图片和视频出缩略图，其余一行一条；说明跟着名字，目录、大小、时间指上去才看。
  assert.equal(await page.locator(".artifacts__thumb-card").count(), 5, "四张图 + 一段视频出缩略图");
  assert.equal(await page.locator(".artifacts__line").count(), 7, "三个网页、两份方案、两份音频，一行一条");
  assert.match(await card("first.html").innerText(), /^\s*first\.html\s+首页改版的样机\s*$/);
  assert.match(await card("only.mp4").innerText(), /only\.mp4\s+成片，横屏/);
  assert.match(await card("second.html").innerText(), /后来改过/);
  assert.match(await card("half.html").innerText(), /没存全/);
  assert.match(await card("lost.png").innerText(), /已不在/);
  assert.doesNotMatch(await page.locator(".artifacts").innerText(), /pages|shots|2026|KB/, "目录、大小和时间不常驻");
  await card("first.html").hover();
  await page.locator(".ui-hover-tip").filter({ hasText: "首页改版的样机" }).filter({ hasText: /pages · 2(\.0)? KB/ }).waitFor();
  await page.mouse.move(0, 0);

  // 同名的两份带上分得清彼此的那一层目录。
  assert.match(await page.locator("section[aria-label='音频']").innerText(), /抖音[\s\S]*小红书/);

  // 没了的点不动，也不给「打开」。改过的说清楚打开的是哪一份。
  assert.equal(await card("lost.png").getAttribute("aria-disabled"), "true");
  assert.equal(await page.getByRole("button", { name: "用本机应用打开 lost.png" }).count(), 0);
  await card("second.html").hover();
  await page.locator(".ui-hover-tip").filter({ hasText: "打开的是交付时的那一份" }).waitFor();

  // 从中间那一张点进去：计数按它在组里的位置，不是从 1 开始数。
  await card("two.png").click();
  await page.locator("[aria-label='文件查看']").waitFor();
  assert.match(await page.locator(".file-viewer__title small").textContent(), /^shots\/two\.png/, "只给程序认的那段地址不露出来");
  await page.locator(".file-viewer").getByRole("button", { name: "更多" }).click();
  await page.getByRole("menuitem", { name: "下载" }).waitFor();
  assert.equal(await page.getByRole("menuitem", { name: "删除文件" }).count(), 0, "成品不在这里删");
  await page.keyboard.press("Escape");
  assert.equal(await counter.textContent(), "2 / 3", "计数该是点开那一张在这一组里的位置");

  // 方向键：往后一张、再往后绕回第一张。
  await page.keyboard.press("ArrowRight");
  await page.waitForFunction(() => document.querySelector(".file-viewer__title b")?.textContent === "three.png");
  assert.equal(await counter.textContent(), "3 / 3");
  await page.keyboard.press("ArrowRight");
  await page.waitForFunction(() => document.querySelector(".file-viewer__title b")?.textContent === "one.png");
  assert.equal(await counter.textContent(), "1 / 3", "到头该绕回这一组的第一张");

  // 往前翻：第一张的上一张是最后一张。
  await page.keyboard.press("ArrowLeft");
  await page.waitForFunction(() => document.querySelector(".file-viewer__title b")?.textContent === "three.png");
  assert.equal(await counter.textContent(), "3 / 3");

  // 只用鼠标的人走按钮，效果一样。
  await page.getByRole("button", { name: "下一张" }).click();
  await page.waitForFunction(() => document.querySelector(".file-viewer__title b")?.textContent === "one.png");
  await page.getByRole("button", { name: "上一张" }).click();
  await page.waitForFunction(() => document.querySelector(".file-viewer__title b")?.textContent === "three.png");

  // 侧栏里正在打字：这两个键是光标在输入框里挪，不许把图翻走。
  await page.locator("#fixture-input").click();
  await page.keyboard.type("abc");
  await page.keyboard.press("ArrowLeft");
  // 翻页是 keydown 监听里同步 setState 的；press 返回时它已派发完，冲刷掉排下的渲染，
  // 要翻的话此刻已经翻了（正向那几条也是同一条路，见上面的 waitForFunction）。
  await settlePage(page);
  assert.equal(await shownPath(), "three.png", "输入框里按方向键不该翻页");

  // 组是分开的：网页那一组翻的是网页，不会窜进图片里。
  await card("first.html").click();
  await page.waitForFunction(() => document.querySelector(".file-viewer__title b")?.textContent === "first.html");
  assert.equal(await counter.textContent(), "1 / 3", "网页组该按它自己的长度计数");
  await page.getByRole("button", { name: "下一个" }).click();
  await page.waitForFunction(() => document.querySelector(".file-viewer__title b")?.textContent === "second.html");

  // 非图片不接管方向键：那一屏是横向滚得动的正文，键留给它。
  await page.locator(".file-viewer__body").click({ position: { x: 40, y: 40 } });
  await page.keyboard.press("ArrowLeft");
  await settlePage(page);
  assert.equal(await shownPath(), "second.html", "非图片上方向键不该翻页");

  // 一组只有一个：整组控件都不出现。
  await card("only.mp4").click();
  await page.waitForFunction(() => document.querySelector(".file-viewer__title b")?.textContent === "only.mp4");
  assert.equal(await page.locator(".file-viewer__reel").count(), 0, "只有一个产物的组不该出现翻页控件");

  // 文件树里那一层是混着的：翻页只在同类里走，不会从图片翻出一份 .txt——方向键在文本上
  // 又不接管，翻过去人就被晾在半路。
  const row = (name) => page.locator(".file-tree__row")
    .filter({ has: page.locator(".file-tree__name", { hasText: name }) }).first();
  await row("keep.png").click();
  await page.waitForFunction(() => document.querySelector(".file-viewer__title b")?.textContent === "keep.png");
  assert.equal(await counter.textContent(), "1 / 2", "混着的一层里只该把图片算进这一串");
  await page.keyboard.press("ArrowRight");
  await page.waitForFunction(() => document.querySelector(".file-viewer__title b")?.textContent === "other.png");
  assert.equal(await counter.textContent(), "2 / 2", "下一张该是同层的另一张图，不是中间那份 .txt");

  // 非图片那一串同样成立：它们自成一串，用按钮翻。
  await row("notes.txt").click();
  await page.waitForFunction(() => document.querySelector(".file-viewer__title b")?.textContent === "notes.txt");
  assert.equal(await counter.textContent(), "1 / 2", "文本该跟文本一串");
  await page.getByRole("button", { name: "下一个" }).click();
  await page.waitForFunction(() => document.querySelector(".file-viewer__title b")?.textContent === "readme.md");

  // 成员那边的同名文件：写明是谁交的，点开、下一层链接读的都是他那边的那一份。
  const plans = page.locator(".artifacts__line").filter({ hasText: "方案.md" });
  assert.match(await plans.nth(1).innerText(), /写方案的成员/);
  const asked = [];
  page.on("request", (request) => { if (request.url().endsWith("/file/locate")) asked.push(...request.postDataJSON().paths); });
  await plans.nth(1).click();
  await page.locator(".file-viewer").getByText("member-1 的这一份").waitFor();
  assert.deepEqual(await plans.evaluateAll((rows) => rows.map((row) => row.classList.contains("is-active"))), [false, true]);
  // 存了的点得开、没存的只剩文字；没有一处还带着原来的位置，也没有一处去工作目录里找过。
  const home = artifacts.at(-1).path.replace(/docs\/方案\.md$/, "");
  const doc = page.locator(".file-viewer .task-markdown");
  await doc.locator("a", { hasText: "docs/c d.html" }).waitFor();
  assert.deepEqual(await doc.locator("a").evaluateAll((links) => links.map((link) => [link.textContent, decodeURIComponent(link.getAttribute("href"))])), [
    ["看样机", `${home}.workspace/docs/样机.html`], ["绝对的", `${home}.disk/r/page.html`], ["地址的", `${home}.disk/r/page.html`], ["docs/c d.html", `${home}.workspace/docs/c d.html`],
    // 字一样，写成链接的和写成行内代码的是两个文件。
    ["样机.html", `${home}.workspace/样机.html`], ["a.png", `/api/tasks/task-1/file/raw?path=${home}.workspace/a.png`], ["站外", "https://example.com/x"],
  ]);
  assert.equal(await doc.locator("[role=link]").count(), 0);
  assert.match(await doc.locator("p").nth(1).innerText(), /甲，乙，丙，丁，戊，己，庚，src\/a\.ts，[\s\S]*没存的图[\s\S]*，没存的片。/);
  assert.equal(await doc.locator("img").count(), 1);
  const followed = page.waitForRequest((request) => new URL(request.url()).searchParams.get("path") === `${home}.disk/r/page.html`);
  await doc.getByText("绝对的").click();
  await followed;
  assert.equal(await page.locator(".file-viewer__title").innerText().then((text) => /(^|\s)\/r\/page\.html/.test(text)), true);
  assert.deepEqual(asked.filter((path) => !path.startsWith(home)), []);
  // 没另存、就在项目目录里的那种：引用从它自己那个根算，爬不出去。
  asked.length = 0;
  await plans.nth(0).click();
  await page.locator(".file-viewer").getByText("task-1 的这一份").waitFor();
  assert.equal(await page.locator(".file-viewer").getByText("出不去").count(), 1);
  const own = artifacts.at(-2).path.replace(/docs\/方案\.md$/, "");
  const source = page.locator(".file-viewer .task-file-link").filter({ hasText: "src/a.ts" });
  await source.waitFor();
  assert.deepEqual(asked.filter((path) => !path.startsWith(own)), []);
  await Promise.all([
    page.waitForRequest((request) => new URL(request.url()).searchParams.get("path") === `${own}src/a.ts`),
    source.click(),
  ]);

  // 一件都没有：一句话，和一个去「文件」的入口。
  artifacts = [];
  await page.getByRole("button", { name: "重新读取生成物" }).click();
  await page.getByText("这个任务没有交出成品文件。").waitFor();
  await page.getByRole("button", { name: "去文件里找" }).click();
  assert.equal(await page.locator("#fixture-tab").textContent(), "files");

  console.log("file reel test passed");
} finally {
  await browser?.close();
  await web.close();
}
