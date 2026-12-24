import assert from "node:assert/strict";
import { launchChrome, startWebServer } from "./dom-stage.mjs";
import { afterFrames, animationsSettled, settlePage } from "./wait-until.mjs";

// 随手记正文：看的是渲染好的，写的是带记号的原文。这条钉住的规矩是**鼠标从不换界面，动了键盘才换**：
// ① 点哪个字，光标就画在哪个字上，画面一个像素都不动；一打字就地换成原文，字插在点的地方，那一行不动；
// ② 焦点离开，画回渲染态，刚才那一行还在原处；
// ③ 双击、三击、双击后按住拖、拖选都是浏览器自己的选择：跨粗体 / 代码的一个词也是整个选中，点一下就取消；
// ④ 切去别的窗口再回来，光标还在；⑤ 换一条从头看起；
// ⑥ 每个画出来的字都对得上原文，不管隔着什么记号、引用前缀、制表符、Windows 换行；
// ⑦ 一大段没有换行的字滚到后面再切走，看着的那几个字还在原处；
// ⑧ 输入法从第一个字母起就在输入框里。
const filler = (from) => Array.from({ length: 30 }, (_, index) => `填充段落 ${from + index}，凑够一屏以上的高度。`).join("\n\n");
const BODY = [
  "# 开头标题", filler(0),
  "## 中段 headword 标题",
  "普通一句 plainword 后面\n软换行 softword 接着写",
  "前面 **加粗 boldword 里面** 后面 afterbold 结束",
  "看 [链接文字](https://example.com/afterlink/path) 之后 afterlink 的字",
  "行内 `inlinecode` 之后 aftercode 的字，转义 \\*星号\\* 之后 escword",
  "- 列表一\n- 列表二 listword\n  - 嵌套 nestword\n- [ ] 待办 todoword",
  "> 引用 quoteword 一句",
  "```ts\nconst first = 1;\n  const codeword = first;\n```",
  "| 甲 | 乙 |\n| --- | --- |\n| 格子 | cellword |",
  "中段的最后 lastword",
  filler(100),
].join("\n\n");
const WORDS = ["headword", "plainword", "softword", "boldword", "afterbold", "aftercode", "escword", "listword", "nestword", "todoword", "quoteword", "codeword", "cellword", "lastword"];

// 每个字都要对得上的一份：记号里藏着跟正文一样的字，折行后面跟着缩进和引用记号。
const TRICKY = [
  "# alpha alpha alpha alpha alpha alpha alpha alpha targetword end",
  "实体 &amp;amp 后面 &#35;井号 &lt;lt&gt; &amp;amp; 不认识的 &nosuch; 尾巴",
  "转义 \\*a\\* \\& \\\\ 反斜杠 C:\\dir",
  "```text\ntext content\n\n  缩进 text\n```",
  "行内 `` `tick` `` 后面，`code` 里 ` pad ` 尾巴",
  "> 引用 > 一句  \n> 硬换行\n>   缩进续行 `跨\n> 行` 完\n>\n> ```js\n> js()\n> ```",
  "- 列表\n  续行\n\n  ```sh\n  sh run\n  ```\n- 二 **粗 _斜_ 体** ~~删~~",
  "    indented code\n    second",
  "https://example.com/a?b=1&amp=2 和 www.example.com 和 me@example.com 和 <https://auto.link/x>",
  "提到 [[task:abc123]] 之后，<b>原样</b> 标签",
  "| a | a\\|b |\n| --- | --- |\n| `a` | a &amp; a |",
  "<div>\nhtml 块\n</div>",
  "> 第一行\n> \\>quoteesc 尾巴\n>     > lazyliteral",
  "  ```\n\ttabcode\n  ```",
  "```\n{\n\t\ttwotabs\n```",
  "- 项\n\n\t\ttablist\n\n  >\t> \t  deepquote",
  "引用里 [没收尾 www.unbalanced.com 后面 a_b@unbalanced.com 尾 unbaltail",
  "软换行\n&#32;spaceword 硬换行\\\n&#32;hardword",
  "链接里 [标签 [[task:abc]] linktail](https://example.com) 之后",
  "前文 Type**Script** 后文，又 Java`Script` 后文",
].join("\n\n");
const LONG = Array.from({ length: 400 }, (_, index) => `片段${String(index).padStart(3, "0")}内容内容内容。`).join("");

const web = await startWebServer();
let browser;
try {
  browser = await launchChrome();
  const page = await browser.newPage({ viewport: { width: 1180, height: 860 } });
  const note = (id, body, updatedAt) => ({ id, projectId: "p1", body, attachments: [], taskLinks: [], createdAt: 1756000000000, updatedAt });
  const rows = [note("note-a", BODY, 1756000002000), note("note-b", `# 另一条\n\n${filler(200)}`, 1756000001000),
    note("note-tricky", TRICKY, 1756000000900), note("note-crlf", "# 回车\r\n\r\n第一行\r\n第二行 crlfword 尾巴", 1756000000800), note("note-long", LONG, 1756000000700)];
  await page.route("**/api/**", (route) => {
    const request = route.request();
    const id = /^\/api\/notes\/(.+)$/.exec(new URL(request.url()).pathname)?.[1];
    const saved = id && rows.find((row) => row.id === id);
    if (saved && request.method() === "PATCH") Object.assign(saved, JSON.parse(request.postData()));
    const listed = new URL(request.url()).pathname === "/api/notes" ? rows : [];
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(saved || listed) });
  });
  await page.goto(`${web.origin}/scripts/fixtures/notes-panel.html`);

  const preview = page.locator(".note-editor-preview");
  const editor = page.locator(".note-editor textarea");
  await preview.locator("h1").waitFor();
  await animationsSettled(page);

  /** 渲染态里某个词的方框；先把它滚到视口中间。 */
  const wordBox = (word, scroll = true) => preview.evaluate((root, { word, scroll }) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const at = walker.currentNode.data.indexOf(word);
      if (at < 0) continue;
      if (scroll) walker.currentNode.parentElement.scrollIntoView({ block: "center" });
      const range = document.createRange();
      range.setStart(walker.currentNode, at);
      range.setEnd(walker.currentNode, at + word.length);
      const { left, top, width, height } = range.getBoundingClientRect();
      return { left, top, width, height, middle: top + height / 2 };
    }
    return null;
  }, { word, scroll });
  /** 编辑态的光标位置，和它在屏幕上的高度（把原文照样排一份量出来，跟被测代码各量各的）。 */
  const caret = () => editor.evaluate((textarea) => {
    const mirror = document.createElement("div");
    const style = getComputedStyle(textarea);
    for (const name of ["font", "letterSpacing", "lineHeight", "padding"]) mirror.style[name] = style[name];
    Object.assign(mirror.style, { position: "fixed", top: 0, boxSizing: "border-box", width: `${textarea.clientWidth}px`, whiteSpace: "pre-wrap", overflowWrap: "break-word" });
    const marker = document.createElement("span");
    marker.textContent = "​";
    mirror.append(textarea.value.slice(0, textarea.selectionStart), marker, textarea.value.slice(textarea.selectionStart));
    document.body.append(mirror);
    const rect = marker.getBoundingClientRect();
    const middle = rect.top + rect.height / 2 - mirror.getBoundingClientRect().top - textarea.scrollTop + textarea.getBoundingClientRect().top;
    mirror.remove();
    return { start: textarea.selectionStart, end: textarea.selectionEnd, scrollTop: textarea.scrollTop, focused: document.activeElement === textarea, middle };
  });
  const leave = async () => {
    await page.locator(".notes-list-tools input").click();
    await preview.waitFor();
  };
  const near = (actual, expected, message) => assert.ok(Math.abs(actual - expected) <= 3, `${message}：${actual} vs ${expected}`);

  const drawn = page.locator(".note-caret");
  /** 点一下：画面不动，光标画在点的地方，返回它在原文的位置。 */
  const clickAt = async (word) => {
    const box = await wordBox(word);
    assert.ok(box, `渲染出来找得到 ${word}`);
    await page.mouse.click(box.left + 1, box.middle);
    assert.equal(await preview.count(), 1, "点一下不换界面");
    assert.deepEqual(await wordBox(word, false), box, "点一下画面不动");
    const line = await drawn.boundingBox();
    near(line.x, box.left, `${word} 前面画着光标`);
    near(line.y + line.height / 2, box.middle, `${word} 那一行画着光标`);
    const { start, focused } = await caret();
    assert.ok(focused, "点完直接能打字");
    return { start, box };
  };

  // ①② 每一种写法都点一遍词首，打一个字再删掉，进去、出来各对一次位。
  for (const word of WORDS) {
    const { start, box } = await clickAt(word);
    assert.equal(start, BODY.indexOf(word), `点 ${word} 光标就在它前面，不是 ${JSON.stringify(BODY.slice(start, start + 12))}`);
    await page.keyboard.type("x");
    await preview.waitFor({ state: "detached" });
    assert.equal(await editor.inputValue(), `${BODY.slice(0, start)}x${BODY.slice(start)}`, `字插在 ${word} 前面`);
    near((await caret()).middle, box.middle, `${word} 那一行换成原文时不动`);
    await page.keyboard.press("Backspace");
    await leave();
    near((await wordBox(word, false)).middle, box.middle, `${word} 那一行画回去时不动`);
  }

  // 方向键也是要改：换成原文，从点的地方挪一格。
  const { start: beside } = await clickAt("plainword");
  await page.keyboard.press("ArrowRight");
  await preview.waitFor({ state: "detached" });
  assert.equal((await caret()).start, beside + 1, "方向键从点的地方走");
  await leave();

  // ④ 切走窗口：textarea 收到失焦，但它仍是页面里的焦点。
  await clickAt("plainword");
  await editor.evaluate((textarea) => textarea.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  await settlePage(page);
  assert.equal(await drawn.count(), 1, "切走窗口再回来光标还画着");
  await page.keyboard.type("x");
  await preview.waitFor({ state: "detached" });
  await editor.evaluate((textarea) => textarea.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  await settlePage(page);
  assert.equal(await preview.count(), 0, "正在写的时候切走再回来还在写");
  await page.keyboard.press("Backspace");
  await leave();

  // ⑧ 输入法：第一个字母起就落在输入框里，组字期间换界面不打断它。
  const { start: composeAt } = await clickAt("plainword");
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "n", selectionStart: 1, selectionEnd: 1 });
  await preview.waitFor({ state: "detached" });
  await cdp.send("Input.imeSetComposition", { text: "ni", selectionStart: 2, selectionEnd: 2 });
  await cdp.send("Input.insertText", { text: "你" });
  assert.equal(await editor.inputValue(), `${BODY.slice(0, composeAt)}你${BODY.slice(composeAt)}`, "组完的字落在点的地方，不多不少");
  await page.keyboard.press("Backspace");
  await leave();

  // ③ 拖选：留在渲染态，选中的就是拖过的字；点一下取消选择。
  const selected = () => page.evaluate(() => window.getSelection().toString());
  const drag = await wordBox("plainword");
  await page.mouse.move(drag.left, drag.middle);
  await page.mouse.down();
  await page.mouse.move(drag.left + drag.width, drag.middle, { steps: 6 });
  await page.mouse.up();
  await settlePage(page);
  assert.equal(await selected(), "plainword", "选中的还在，能直接复制");
  assert.equal(await drawn.count(), 0, "选着字时不放光标");
  await page.keyboard.press("ControlOrMeta+a");
  const all = await selected();
  assert.ok(all.includes("开头标题") && all.includes("lastword") && !all.includes("另一条"), "全选只选正文，不带上列表");
  await page.mouse.click(drag.left + 1, drag.middle);
  await settlePage(page);
  assert.equal(await selected(), "", "点一下取消选择");
  assert.equal(await preview.count(), 1, "鼠标从不换界面");

  // 点正文下面的空白：接着往后写。
  await preview.evaluate((root) => { root.scrollTop = root.scrollHeight; });
  const area = await preview.boundingBox();
  await page.mouse.click(area.x + area.width / 2, area.y + area.height - 4);
  assert.equal((await caret()).start, BODY.length, "点末尾空白，光标在文末");
  await leave();

  // ⑤ 换一条：从头看起，也不带着上一条的光标。
  await page.getByRole("button", { name: /另一条/ }).click();
  await preview.locator("h1", { hasText: "另一条" }).waitFor();
  assert.equal(await preview.evaluate((root) => root.scrollTop), 0, "换一条从头看起");

  // ⑥ 逐字核对：画出来的每个字，记下的原文位置上就是它（转义、实体则是那个记号的开头）。
  const open = async (title, text) => {
    await page.getByRole("button", { name: title }).click();
    await preview.getByText(text).first().waitFor();
  };
  await open(/alpha alpha/, "targetword");
  const { wrong, unmapped } = await preview.evaluate((root, source) => {
    const wrong = [];
    const unmapped = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const seen = new Map();
    while (walker.nextNode()) {
      const text = walker.currentNode.data;
      const holder = walker.currentNode.parentElement.closest("[data-source-map]");
      if (!holder) {
        if (text.trim()) unmapped.push(text);
        continue;
      }
      const pieces = holder.dataset.sourceMap.split(" ").map((piece) => piece.split(":").map(Number));
      const from = seen.get(holder) ?? 0;
      seen.set(holder, from + text.length);
      [...text].forEach((char, index) => {
        if (!char.trim()) return;
        const piece = pieces.findLast(([start]) => start <= from + index);
        const at = piece[1] + from + index - piece[0];
        const reference = /^&#?\w+;/.exec(source.slice(at))?.[0];
        const decoded = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&#35;": "#" }[reference];
        const escaped = source[at] === "\\" && source[at + 1] === char;
        if (source[at] !== char && !escaped && decoded !== char) wrong.push(`${char}@${at} 在「${text}」，原文那儿是「${source.slice(at, at + 6)}」`);
      });
    }
    return { wrong, unmapped };
  }, TRICKY);
  assert.deepEqual(wrong, [], "每个字都对得上原文");
  assert.deepEqual(unmapped, [], "没有哪段字丢了原文位置");
  for (const [shown, source, skip = 0] of [
    ["text content", "text content"], ["`tick`", "`tick`"], ["&amp ", "&amp;amp 后面"], ["amp 后面", "amp 后面"],
    [">quoteesc", "\\>quoteesc"], ["> lazyliteral", "> lazyliteral"], ["tabcode", "tabcode"], ["twotabs", "twotabs"], ["tablist", "tablist"], ["deepquote", "deepquote"],
    ["unbaltail", "unbaltail"], ["spaceword", "spaceword"], ["hardword", "hardword"],
  ]) {
    assert.equal((await clickAt(shown)).start, TRICKY.indexOf(source) + skip, `点「${shown}」光标落在原文的那个字上`);
    await leave();
  }

  // ③ 双击、三击、双击后按住拖。
  const multiClick = async (word, clickCount) => {
    const box = await wordBox(word);
    await page.mouse.click(box.left + box.width / 2, box.middle, { clickCount });
    await afterFrames(page);
    assert.equal(await preview.count(), 1, "连点几下都不换界面");
    return (await selected()).trim();
  };
  assert.equal(await multiClick("targetword", 2), "targetword", "双击长标题里的词");
  assert.equal(await multiClick("Script", 2), "TypeScript", "一个词中间加了粗，双击仍是整个词");
  assert.equal(await multiClick("Java", 2), "JavaScript", "一个词中间是行内代码，双击仍是整个词");
  assert.equal(await multiClick("targetword", 3), TRICKY.split("\n")[0].slice(2), "三击选中整行，不带记号");
  const from = await wordBox("targetword");
  const to = await wordBox("end", false);
  await page.mouse.click(from.left + from.width / 2, from.middle);
  await page.mouse.move(from.left + from.width / 2, from.middle);
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.move(to.left + to.width / 2, to.middle, { steps: 6 });
  await page.mouse.up({ clickCount: 2 });
  assert.equal((await selected()).trim(), "targetword end", "双击后按住拖，按词扩选");

  // Windows 换行：textarea 只认 \n，前面有几个换行都不许偏。
  await open(/回车/, "crlfword");
  assert.equal((await clickAt("crlfword")).start, "# 回车\n\n第一行\n第二行 ".length, "Windows 换行不让光标偏移");
  await leave();

  // ⑦ 光标留在开头，滚到后面再切走：最上面露出来的字还在最上面。
  await open(/片段000/, "片段399");
  const opening = await wordBox("片段000", false);
  await page.mouse.click(opening.left + 1, opening.middle);
  await page.keyboard.press("ArrowRight");
  await preview.waitFor({ state: "detached" });
  const topOf = (selector) => page.locator(selector).evaluate((element) => {
    // 编辑态量不到字，照样排一份；渲染态直接量。取第一个正中露在视口里的字。
    const area = element.getBoundingClientRect();
    let node = element.querySelector?.("[data-source-map]")?.firstChild;
    let shift = 0;
    let mirror = null;
    if (element instanceof HTMLTextAreaElement) {
      mirror = document.createElement("div");
      const style = getComputedStyle(element);
      for (const name of ["font", "letterSpacing", "lineHeight", "padding"]) mirror.style[name] = style[name];
      Object.assign(mirror.style, { position: "fixed", top: 0, boxSizing: "border-box", width: `${element.clientWidth}px`, whiteSpace: "pre-wrap", overflowWrap: "break-word" });
      mirror.textContent = element.value;
      document.body.append(mirror);
      node = mirror.firstChild;
      shift = area.top - element.scrollTop - mirror.getBoundingClientRect().top;
    }
    const range = document.createRange();
    let found = null;
    for (let index = 0; index < node.length && found === null; index += 1) {
      range.setStart(node, index);
      range.setEnd(node, index + 1);
      const rect = range.getBoundingClientRect();
      if (rect.top + rect.height / 2 + shift >= area.top) found = index;
    }
    mirror?.remove();
    return found;
  });
  await editor.evaluate((textarea) => { textarea.scrollTop = textarea.scrollHeight * 0.7; });
  await afterFrames(page);
  const topBefore = await topOf(".note-editor textarea");
  assert.ok(topBefore > 2000, "确实滚到后面了");
  await leave();
  const topAfter = await topOf(".note-editor-preview");
  assert.ok(Math.abs(topAfter - topBefore) <= 60, `切走后最上面还是那一行：${topBefore} → ${topAfter}`);

  console.log("notes caret test passed");
} finally {
  await browser?.close();
  await web.close();
}
