import assert from "node:assert/strict";
import { launchChrome, startWebServer } from "./dom-stage.mjs";
import { afterFrames, animationsSettled, settlePage } from "./wait-until.mjs";

// 随手记正文：看的是渲染好的，写的是带记号的原文。这条钉住的规矩是**鼠标从不换界面，动了键盘才换**：
// ① 点哪个字，光标就画在哪个字上，画面一个像素都不动；一打字就地换成原文，字插在点的地方，那一行不动；
// ② 焦点离开，画回渲染态，刚才那一行还在原处；
// ③ 双击、三击、双击后按住拖、拖选都是浏览器自己的选择：跨粗体 / 代码的一个词也是整个选中，点一下就取消；
//    选中的就是接下来要动的：复制拿到看见的字，打字、退格、粘贴、剪切、方向键、组字改的都是它；
// ④ 切去别的窗口再回来，光标还在；⑤ 换一条从头看起；
// ⑥ 每个画出来的字都对得上原文，不管隔着什么记号、引用前缀、制表符、Windows 换行；
// ⑦ 一大段没有换行的字滚到后面再切走，看着的那几个字还在原处；
// ⑧ 输入法从第一个字母起就在输入框里；
// ⑨ 从右往左的字，光标也画在点的那条边上；⑩ 几万个实体的长笔记，点一下不卡；
// ⑪ 屏幕上连着、原文里不连着的一段（隔着脚注、只选了半截粗体），打字、删除、剪切、粘贴、组字都只动选中的字。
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

const PICK = "# 选区标题\n\nalpha beta gamma delta\n\n前文 Type**Script** 后文 **wholebold** 尾\n\nlast paragraph";
const RTL = "双向标题\n\nשלום עולם סוף\n\nend";
/** 只有一个字母、一个词中间换了样式、数字和标点夹在中间：旁边的字说明不了它往哪边写。 */
const RTL_EDGES = "单字标题\n\nש\n\n**ב**לום\n\nד 12 (ה) tail";
/** 屏幕上连着、原文里不连着：脚注写在中间，画在文末。 */
const SPLIT = "# 分家标题\n\nStart[^a] end.\n\nMIDDLE important.\n\n[^a]: DEFNOTE\n\nbefore **boldword** after\n\nTAIL KEEP\n\n**![图](/pic.png)picword** tail";
const DENSE = `稠密标题\n\n${"a&amp;".repeat(30000)}`;

const web = await startWebServer();
let browser;
try {
  browser = await launchChrome();
  const page = await browser.newPage({ viewport: { width: 1180, height: 860 } });
  const note = (id, body, updatedAt) => ({ id, projectId: "p1", body, attachments: [], taskLinks: [], createdAt: 1756000000000, updatedAt });
  const rows = [note("note-a", BODY, 1756000002000), note("note-b", `# 另一条\n\n${filler(200)}`, 1756000001000),
    note("note-tricky", TRICKY, 1756000000900), note("note-crlf", "# 回车\r\n\r\n第一行\r\n第二行 crlfword 尾巴", 1756000000800), note("note-long", LONG, 1756000000700),
    note("note-pick", PICK, 1756000000600), note("note-rtl", RTL, 1756000000500), note("note-dense", DENSE, 1756000000400),
    note("note-split", SPLIT, 1756000000300), note("note-rtl-edges", RTL_EDGES, 1756000000200)];
  await page.route("**/api/**", (route) => {
    const request = route.request();
    const id = /^\/api\/notes\/(.+)$/.exec(new URL(request.url()).pathname)?.[1];
    const saved = id && rows.find((row) => row.id === id);
    if (saved && request.method() === "PATCH") Object.assign(saved, JSON.parse(request.postData()));
    const listed = new URL(request.url()).pathname === "/api/notes" ? rows : [];
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(saved || listed) });
  });
  await page.route("**/pic.png", (route) => route.fulfill({
    contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30"><rect width="30" height="30" fill="red"/></svg>',
  }));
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
  const selected = () => page.evaluate(() => {
    const painted = CSS.highlights.get("note-picked");
    return painted ? [...painted].map(String).join("") : "";
  });
  /** 真按一次复制，拿剪贴板事件里最后写进去的东西。 */
  const copied = async () => {
    await page.evaluate(() => {
      window.copied = null;
      window.addEventListener("copy", (event) => {
        window.copied = { prevented: event.defaultPrevented, text: event.clipboardData.getData("text/plain"), html: event.clipboardData.getData("text/html") };
      }, { once: true });
    });
    await page.keyboard.press("ControlOrMeta+c");
    await page.waitForFunction(() => window.copied);
    return page.evaluate(() => window.copied);
  };
  const drag = await wordBox("plainword");
  await page.mouse.move(drag.left, drag.middle);
  await page.mouse.down();
  await page.mouse.move(drag.left + drag.width, drag.middle, { steps: 6 });
  await page.mouse.up();
  await settlePage(page);
  assert.equal(await selected(), "plainword", "选中的还画着");
  assert.equal((await copied()).text, "plainword", "能直接复制");
  assert.equal(await drawn.count(), 0, "选着字时不放光标");
  await page.keyboard.press("ControlOrMeta+a");
  const all = (await copied()).text;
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

  // ③ 选中的就是接下来要动的那一段。每次都从同一份正文开始，改完撤掉。
  await open(/选区标题/, "gamma");
  const pick = async (word) => {
    const box = await wordBox(word);
    await page.mouse.dblclick(box.left + box.width / 2, box.middle);
    await afterFrames(page);
    assert.equal((await selected()).trim(), word === "Script" ? "TypeScript" : word, `选中了 ${word}`);
    return box;
  };
  const edits = async (word, act, expected, message) => {
    await pick(word);
    await act();
    await preview.waitFor({ state: "detached" });
    assert.equal(await editor.inputValue(), expected, message);
    await editor.fill(PICK);
    await leave();
  };
  const press = (key) => () => page.keyboard.press(key);
  await edits("gamma", () => page.keyboard.type("Z"), PICK.replace("gamma", "Z"), "选着词打字，换掉的就是它");
  await edits("gamma", press("Backspace"), PICK.replace("gamma", ""), "选着词退格，删掉的就是它");
  await edits("gamma", press("ControlOrMeta+x"), PICK.replace("gamma", ""), "剪切也删掉它");
  await edits("Script", press("Backspace"), PICK.replace("Type**Script**", ""), "跨粗体的词整个删掉，不剩半对记号");
  await edits("wholebold", () => page.keyboard.type("Z"), PICK.replace("wholebold", "Z"), "只选了粗体里的字，换完还是粗体");
  await pick("beta");
  await copied();
  await edits("gamma", press("ControlOrMeta+v"), PICK.replace("gamma", "beta"), "粘贴换掉的就是它");
  await pick("gamma");
  await page.keyboard.press("ArrowRight");
  await preview.waitFor({ state: "detached" });
  assert.equal((await caret()).start, PICK.indexOf("gamma") + "gamma".length, "方向键从选区那头走");
  await leave();

  // 跨段拖选、按住 Shift 扩选；复制的是看见的字，富文本不带界面自己的类名。
  const head = await wordBox("beta");
  const tail = await wordBox("wholebold", false);
  await page.mouse.move(head.left, head.middle);
  await page.mouse.down();
  await page.mouse.move(tail.left + tail.width, tail.middle, { steps: 8 });
  await page.mouse.up();
  const across = await copied();
  assert.ok(across.text.startsWith("beta gamma delta") && across.text.endsWith("wholebold") && !across.text.includes("**"), `复制的是看见的字：${across.text}`);
  assert.match(across.html, /<strong>/, "富文本留着粗体");
  assert.doesNotMatch(across.html, /class=|data-/, "富文本不带界面的类名");
  await page.keyboard.press("Backspace");
  await preview.waitFor({ state: "detached" });
  assert.equal(await editor.inputValue(), "# 选区标题\n\nalpha  尾\n\nlast paragraph", "跨段删掉的就是选中的，粗体记号一起走");
  await editor.fill(PICK);
  await leave();
  await pick("beta");
  const shiftTo = await wordBox("delta", false);
  await page.keyboard.down("Shift");
  await page.mouse.click(shiftTo.left + shiftTo.width - 1, shiftTo.middle);
  await page.keyboard.up("Shift");
  assert.equal((await selected()).trim(), "beta gamma delta", "按住 Shift 点，从刚才选的接着扩");
  // 先点一下，再按住 Shift 点：从光标处选起。
  await page.mouse.click(head.left, head.middle);
  assert.equal(await selected(), "", "重新点一下就取消");
  await page.keyboard.down("Shift");
  await page.mouse.click(shiftTo.left + shiftTo.width - 1, shiftTo.middle);
  await page.keyboard.up("Shift");
  assert.equal((await selected()).trim(), "beta gamma delta", "按住 Shift 点，从光标处选起");
  // 拖到正文外面才松手。
  await page.mouse.move(head.left, head.middle);
  await page.mouse.click(head.left, head.middle);
  await page.mouse.down();
  await page.mouse.move(200, head.middle, { steps: 6 });
  await page.mouse.up();
  assert.equal((await copied()).text.trim(), "选区标题\nalpha", "拖到外面松手，只算正文里的那一截");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Z");
  await preview.waitFor({ state: "detached" });
  assert.equal(await editor.inputValue(), "Z", "全选再打字，一个记号都不剩");
  await editor.fill(PICK);
  await leave();
  // 右键之后选区在浏览器手上，键盘照样动得了它。
  const menu = await pick("gamma");
  await page.mouse.click(menu.left + 4, menu.middle, { button: "right" });
  await page.keyboard.press("Backspace");
  await preview.waitFor({ state: "detached" });
  assert.equal(await editor.inputValue(), PICK.replace("gamma", ""), "右键过后退格删掉的还是它");
  await editor.fill(PICK);
  await leave();

  // ⑪ 屏幕上连着的一段，原文里不一定连着：只动选中的字，没选中的留着，剩下的半截样式还是那个样式。
  await open(/分家标题/, "TAIL KEEP");
  /** 从一个词的一头拖到另一个词的一头；`back` 是从后往前拖。 */
  const dragWords = async (first, last, back = false) => {
    // 图片载好之前还会把后面的字往下推。
    await page.waitForFunction(() => document.querySelector(".note-editor-preview img")?.naturalWidth);
    const [a, b] = [await wordBox(first), await wordBox(last, false)];
    const ends = [[a.left, a.middle], [b.left + b.width, b.middle]];
    const [start, end] = back ? ends.toReversed() : ends;
    await page.mouse.move(...start);
    await page.mouse.down();
    await page.mouse.move(...end, { steps: 6 });
    await page.mouse.up();
    await afterFrames(page);
  };
  const reworks = async (first, last, act, expected, message) => {
    await dragWords(first, last);
    await act();
    await preview.waitFor({ state: "detached" });
    assert.equal(await editor.inputValue(), expected, message);
    await page.keyboard.press("ControlOrMeta+z");
    assert.equal(await editor.inputValue(), SPLIT, `${message}，撤销一次就回来`);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    assert.equal(await editor.inputValue(), expected, `${message}，重做一次就是改好的`);
    await page.keyboard.press("ControlOrMeta+z");
    await leave();
  };
  const middleGone = (text) => `# 分家标题\n\nStart[^a] end.\n\n${text}\n\n[^a]: DEFNOTE\n\n\n\n**![图](/pic.png)picword** tail`;
  const compose = (text) => async () => {
    await cdp.send("Input.imeSetComposition", { text: "ni", selectionStart: 2, selectionEnd: 2 });
    await cdp.send("Input.insertText", { text });
  };
  await reworks("MIDDLE", "KEEP", press("Backspace"), middleGone(""), "没选中的脚注留着");
  await reworks("MIDDLE", "KEEP", press("ControlOrMeta+x"), middleGone(""), "剪切也留着脚注");
  await reworks("MIDDLE", "KEEP", () => page.keyboard.type("Z"), middleGone("Z"), "打字也留着脚注");
  await reworks("MIDDLE", "KEEP", compose("你"), middleGone("你"), "组字也留着脚注");
  const halfBold = (text) => SPLIT.replace("before **bold", `${text}**`);
  await reworks("before", "bold", press("Backspace"), halfBold(""), "粗体选了一半，剩下的还是粗体");
  await reworks("before", "bold", press("ControlOrMeta+x"), halfBold(""), "剪切半截粗体也一样");
  await reworks("before", "bold", () => page.keyboard.type("Z"), halfBold("Z"), "打字换掉半截粗体也一样");
  await reworks("before", "bold", compose("你"), halfBold("你"), "组字换掉半截粗体也一样");
  await dragWords("before", "bold");
  await copied();
  await reworks("before", "bold", press("ControlOrMeta+v"), halfBold("before bold"), "粘贴换掉半截粗体也一样");
  await reworks("boldword", "boldword", press("Backspace"), SPLIT.replace("**boldword**", ""), "粗体整个删掉，不剩空记号");
  // 图片没选中就留着；连图片一起选中的才一起删。
  await reworks("picword", "picword", press("Backspace"), SPLIT.replace("picword", ""), "删掉图片旁边的字，图片还在");
  await reworks("picword", "tail", compose("你"), SPLIT.replace("picword** tail", "你**"), "组字也留着图片");
  await dragWords("KEEP", "picword");
  await page.keyboard.press("Backspace");
  assert.equal(await editor.inputValue(), SPLIT.replace("KEEP\n\n**![图](/pic.png)picword**", ""), "图片在选区里，一起删掉");
  await editor.fill(SPLIT);
  await leave();
  // 单敲一个反引号：旁边落单的那个不许跟它配上对，把没选中的图片吃进去。
  await editor.fill(`${SPLIT}\n\nfoo ![图](/pic.png)\` bartail`);
  await leave();
  const pictures = await preview.locator("img").count();
  await dragWords("foo", "foo");
  await page.keyboard.type("`");
  await leave();
  assert.equal(await preview.locator("img").count(), pictures, "敲一个反引号，图片还在");
  await clickAt("bartail");
  await page.keyboard.type("x");
  await editor.fill(SPLIT);
  await leave();
  // 组字时还没定的样子不往外报。
  await dragWords("before", "bold");
  await cdp.send("Input.imeSetComposition", { text: "ni", selectionStart: 2, selectionEnd: 2 });
  await page.waitForTimeout(900);
  assert.equal(rows.find(({ id }) => id === "note-split").body, SPLIT, "组字中途不保存");
  await cdp.send("Input.insertText", { text: "你" });
  assert.equal(await editor.inputValue(), halfBold("你"));
  await editor.fill(SPLIT);
  await leave();
  // 接着打的字跟在刚打的后面。
  await dragWords("before", "bold");
  await page.keyboard.type("XYZ");
  assert.equal(await editor.inputValue(), halfBold("XYZ"), "接着打的字跟在后面");
  await editor.fill(SPLIT);
  await leave();
  // 从后往前拖出来的，按 Shift 接着扩，动的是前面那头。
  await dragWords("important", "important", true);
  assert.equal(await selected(), "important");
  const further = await wordBox("MIDDLE", false);
  await page.keyboard.down("Shift");
  await page.mouse.click(further.left, further.middle);
  await page.keyboard.up("Shift");
  assert.equal(await selected(), "MIDDLE important", "反着拖的，起点还在后面那头");
  await leave();

  // ⑨ 从右往左的字：点哪个字的哪条边，光标就画在哪条边上。
  await open(/双向标题/, "end");
  for (const [index, side] of [[0, "right"], [3, "left"], [5, "right"], [12, "left"]]) {
    const edge = await preview.evaluate((root, { index, side }) => {
      const node = [...root.querySelectorAll("[data-source-map]")].find((element) => element.textContent.includes("ש")).firstChild;
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + 1);
      const rect = range.getBoundingClientRect();
      return { x: rect[side], inside: rect[side] + (side === "right" ? -1 : 1), y: rect.top + rect.height / 2 };
    }, { index, side });
    await page.mouse.click(edge.inside, edge.y);
    near((await drawn.boundingBox()).x, edge.x, `第 ${index} 个字的 ${side} 边`);
    // 从右往左写：右边是字前，左边是字后。
    assert.equal((await caret()).start, RTL.indexOf("ש") + index + (side === "left" ? 1 : 0), `第 ${index} 个字的 ${side} 边，字插在那儿`);
  }
  await leave();

  await open(/单字标题/, "tail");
  for (const [letter, leftward] of [["ש", true], ["ב", true], ["ל", true], ["ד", true], ["2", false], ["ה", true], ["t", false]]) {
    for (const side of ["left", "right"]) {
      const box = await wordBox(letter);
      const edge = side === "left" ? box.left : box.left + box.width;
      await page.mouse.click(edge + (side === "left" ? 1 : -1), box.middle);
      near((await drawn.boundingBox()).x, edge, `「${letter}」的 ${side} 边`);
      const after = (side === "left") === leftward;
      assert.equal((await caret()).start, RTL_EDGES.indexOf(letter) + (after ? 1 : 0), `点「${letter}」的 ${side} 边，字插在它${after ? "后" : "前"}面`);
    }
  }
  await leave();

  // ⑩ 每两个字就断一处的长笔记。旧解码按断点数平方涨，这一份要好几秒；放宽到一秒，只拦平方不赌机器快慢。
  await open(/稠密标题/, "a&a&");
  const dense = await preview.evaluate((root) => {
    const area = root.getBoundingClientRect();
    const target = document.elementFromPoint(area.left + 60, area.top + 100);
    const init = { bubbles: true, clientX: area.left + 60, clientY: area.top + 100 };
    window.getSelection().removeAllRanges();
    const started = performance.now();
    target.dispatchEvent(new window.MouseEvent("click", init));
    return performance.now() - started;
  });
  assert.ok(dense < 1000, `点一下用了 ${Math.round(dense)}ms`);
  await drawn.waitFor();
  const { start: denseAt } = await caret();
  assert.ok(denseAt > DENSE.indexOf("a&amp;") && denseAt < DENSE.length, `真的落在正文中间：${denseAt}`);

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
