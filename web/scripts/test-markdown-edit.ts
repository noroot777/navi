import assert from "node:assert/strict";
import { createElement } from "react";
import Markdown from "react-markdown";
import { renderToStaticMarkup } from "react-dom/server";
import remarkGfm from "remark-gfm";
import { replaceSelection } from "../src/components/markdownEdit.ts";
import { remarkSourceMap, remarkSourceOffsets, type Span } from "../src/components/markdownSourceMap.ts";
import { remarkSoftBreaks } from "../src/components/markdownPolicy.ts";
import { remarkTaskRefs } from "../src/components/markdownTaskRefs.tsx";

// 选中渲染好的字，改的是原文：**只动选中的，没选中的东西（字、图片、角标）一样不少，样式照旧，记号不露出来。**
// 对账的一方是真的画出来的 HTML，不是被测代码自己那份模型：它漏认一种东西，这里照样看得见。
// ① 逐条写死的例子；② 一篇各种写法都有的样本，任意起止都选一遍；③ 随机拼的正文、随机的选区。

/** 画出来的一样东西：字，或者图片、角标。`style` 是套在外面的样式，`block` 是外面的标题、列表、引用，`leaf` 是第几块。 */
type Shown = { value: string; style: string; span: Span | null; block: string; leaf: number };

const BLOCK = /^(h[1-6]|[uo]l|li|blockquote)$/;
const INLINE = new Set(["strong", "em", "del", "code", "a", "pre", "td", "th"]);
type Hast = { type: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: Hast[] };

function shown(source: string): Shown[] {
  const list: Shown[] = [];
  let leaf = 0;
  const walk = (node: Hast, block: string, style: string[], map: number[][] | null, seen: { count: number }) => {
    if (node.type === "text" || node.type === "raw") {
      for (const value of node.value!) {
        const piece = map?.findLast(([index]) => index! <= seen.count);
        const next = map?.findLast(([index]) => index! <= seen.count + value.length);
        const at = piece && piece[1]! + seen.count - piece[0]!;
        const end = next && next[1]! + seen.count + value.length - next[0]!;
        list.push({ value, style: style.toSorted().join("\t"), span: at === undefined ? null : [at, end!], block, leaf });
        seen.count += value.length;
      }
      return;
    }
    const { tagName, properties = {} } = node;
    // 脚注那一节自己加的标题和返回箭头，不是原文里的。
    if (properties.dataFootnoteBackref !== undefined || properties.id === "footnote-label") return;
    if (properties.dataSourceObject) {
      const child = node.children![0]!;
      const name = child.tagName === "img" ? `图片 ${child.properties!.src}` : `角标 ${child.children![0]!.properties!.href}`;
      list.push({ value: name, style: style.toSorted().join("\t"), span: String(properties.dataSourceObject).split(":").map(Number) as Span, block, leaf });
      return;
    }
    if (tagName && (BLOCK.test(tagName) || /^(p|td|th|pre)$/.test(tagName))) leaf += 1;
    const around = tagName && BLOCK.test(tagName) ? `${block}/${tagName}` : block;
    const own = tagName && INLINE.has(tagName) && !style.includes(tagName) ? [...style, tagName === "a" ? `a ${properties.href}` : tagName] : style;
    const pieces = properties.dataSourceMap ? String(properties.dataSourceMap).split(" ").map((piece) => piece.split(":").map(Number)) : null;
    const count = pieces ? { count: 0 } : seen;
    node.children?.forEach((child) => walk(child, around, own, pieces ?? map, count));
  };
  const grab = () => (tree: Hast) => { walk(tree, "", [], null, { count: 0 }); };
  renderToStaticMarkup(createElement(Markdown, {
    remarkPlugins: [remarkGfm, remarkSourceOffsets, remarkSoftBreaks, remarkTaskRefs, remarkSourceMap] as never,
    rehypePlugins: [grab] as never,
    children: source,
  }));
  return list;
}

/** `picked` 是屏幕上连着的那一段；图片、角标写成 ▣。 */
function change(source: string, from: number, to: number, text: string, all = shown(source)) {
  // 只圈到了换行，等于没选中东西。
  if (all.slice(from, to).every(({ value }) => value === "\n")) return undefined;
  const spans = all.slice(from, to).flatMap(({ span }) => (span && span[0] < span[1] ? [span] : []));
  if (!spans[0]) return undefined;
  const edit = replaceSelection(source, { spans, first: spans[0] }, text);
  return edit && { result: source.slice(0, edit.from) + edit.insert + source.slice(edit.to), caret: edit.caret };
}
const glyph = ({ value, span }: Shown) => (/^(图片|角标) /.test(value) ? "▣" : span ? value : "");

const FOOTNOTE = "Start[^a] end.\n\nMIDDLE important.\n\n[^a]: DEF\n\nTAIL KEEP";
for (const [source, picked, text, expected] of [
  // 脚注画在文末，写在中间：选正文时它没选中。
  [FOOTNOTE, "MIDDLE important.TAIL KEEP", "", "Start[^a] end.\n\n‸\n\n[^a]: DEF\n\n"],
  [FOOTNOTE, "MIDDLE important.TAIL KEEP", "Z", "Start[^a] end.\n\nZ‸\n\n[^a]: DEF\n\n"],
  ["看 [这里][r]\n\n前一段\n\n[r]: https://r.com\n\n后一段", "前一段后一", "", "看 [这里][r]\n\n‸\n\n[r]: https://r.com\n\n段"],
  ["甲[^a] 乙\n\n[^a]: 注", "乙注", "", "甲[^a] ‸\n\n[^a]: "],
  ["甲[^a] 乙丙\n\n[^a]: 注", "甲▣ 乙丙注", "", "‸"],
  // 图片、角标跟字一样：没选中就留着，选中了就删掉。
  ["**![KEEP](a.png)word** tail", "word", "", "**![KEEP](a.png)‸** tail"],
  ["**![KEEP](a.png)word** tail", "word", "Z", "**![KEEP](a.png)Z‸** tail"],
  ["**![KEEP](a.png)word** tail", "▣word", "", "‸ tail"],
  ["**![K][r]字** 后\n\n[r]: a.png", "字", "", "**![K][r]‸** 后\n\n[r]: a.png"],
  ["*字[^a]* 后\n\n[^a]: 注", "字", "", "‸*[^a]* 后\n\n[^a]: 注"],
  ["| 格 | b |\n| - | - |\n| ![k](a.png)字 | c |", "字", "", "| 格 | b |\n| - | - |\n| ![k](a.png)‸ | c |"],
  // 只选了一部分的样式，另一半还是那个样式。
  ["before **boldword** after", "before bold", "", "‸**word** after"],
  ["before **boldword** after", "word after", "", "before **bold‸**"],
  ["before **boldword** after", "before bold", "Z", "Z‸**word** after"],
  ["前 *斜体字* 后", "体字 后", "", "前 *斜‸*"],
  ["前 [链接字](https://e.com) 后", "前 链", "", "‸[接字](https://e.com) 后"],
  ["前 [名字] 后\n\n[名字]: https://r.com", "名", "新", "前 [新‸字][名字] 后\n\n[名字]: https://r.com"],
  ["前 `代码字` 后", "码字 后", "", "前 `代‸`"],
  ["前 ~~划掉字~~ 后", "前 划", "", "‸~~掉字~~ 后"],
  ["**甲乙** 中 **丙丁**", "乙 中 丙", "", "**甲‸丁**"],
  ["**a** **b**", " ", "", "**a‸b**"],
  // 整个选中：删掉时记号一起走，换成别的字时样式留着。
  ["前 **粗体** 后", "粗体", "", "前 ‸ 后"],
  ["前 **粗体** 后", "粗体", "Z", "前 **Z‸** 后"],
  ["前 **粗体** 后", " 粗体 ", "Z", "前Z‸后"],
  // 记号里侧挨着空白就不认：空白在外面，不丢。
  ["**one two** x", "two", "", "**one** ‸ x"],
  ["**one two** x", "two", "Z ", "**one Z** ‸ x"],
  ["_one two_ x", "two", "Z ", "_one Z_ ‸ x"],
  ["~~one two~~ x", "one", " Z", " ~~Z‸ two~~ x"],
  ["**one two** x", " two x", "贴一\n\n贴二", "**one**贴一\n\n贴二‸"],
  // 标点、代码、图片在样式的边上，紧贴着外面的字也不认：外面空一格。
  ["**重要：x**内容", "x", "", "**重要：‸** 内容"],
  ["这是 **`代码`**", "是 ", "", "这‸ **`代码`**"],
  // 新写的字里有记号：不许跟旁边的配上对。
  ["x `codeword` y", "codeword", "a`b", "x ``a`b‸`` y"],
  ["x `codeword` y", "codeword", "`", "x `` `‸ `` y"],
  ["`a` word `b`", "word", "x`y", "`a` x\\`y‸ `b`"],
  ["| 甲 | 乙 |\n| --- | --- |\n| 丙 | 丁 |", "乙丙", "a|b\nc", "| 甲 | a\\|b c‸ |\n| --- | --- |\n|  | 丁 |"],
  ["看 https://e.com 后", " 后", "Z", "看 https://e.com Z‸"],
  // 单敲一个标点也一样：没选中的图片、字不许被它配成对吃进去。
  ["foo ![KEEP](/pic.svg)` tail", "foo", "`", "\\`‸ ![KEEP](/pic.svg)` tail"],
  ["foo bar` tail", "foo ", "`", "\\`‸bar` tail"],
  ["foo bar", "foo", "#", "\\#‸ bar"],
  // 留下的字不许变成记号。
  ["a - b", "a ", "", "‸\\- b"],
  // 块：各删各的，外壳留着。
  ["```js\none\ntwo\n```\n\n后面", "two\n后", "", "```js\none\n‸\n```\n\n面"],
  ["```js\none\n```\n\n后面", "one", "Z", "```js\nZ‸\n```\n\n后面"],
  ["> 一\n> 二\n\n后", "一二", "", "> ‸\n\n后"],
  ["段\n- x", "x", "", "段\n‸"],
  ["标题\n===\n\n后", "标题", "", "‸\n\n后"],
  ["a [[task:abc]] b", "abc", "", "a ‸ b"],
] as const) {
  const all = shown(source).filter(({ value }) => value !== "\n" || picked.includes("\n"));
  const starts = all.map((_, index) => all.slice(0, index).map(glyph).join("").length);
  const at = all.map(glyph).join("").indexOf(picked);
  const end = at + picked.length;
  assert.ok(at >= 0, `「${picked}」在画出来的字里：${all.map(glyph).join("")}`);
  const last = starts.findLastIndex((start) => start < end) + 1;
  const made = change(source, starts.indexOf(at), last, text, all);
  assert.ok(made, `${JSON.stringify(source)} 选「${picked}」换成「${text}」改得成`);
  assert.equal(`${made.result.slice(0, made.caret)}‸${made.result.slice(made.caret)}`, expected, `${JSON.stringify(source)} 选「${picked}」换成「${text}」`);
}

/** 新写的字都是这几个，正文里没有。 */
const TYPED = /[ΩΨ]/;
const isBlank = ({ value }: Shown) => !value.trim();
/** 改完之后画出来的，跟没选中的那些对一遍；对得上给 null。 */
function mismatch(source: string, from: number, to: number, text: string, all: Shown[]): string | null | undefined {
  const made = change(source, from, to, text, all);
  if (made === undefined) return null;
  if (made === null) return undefined;
  const rest = [...all.slice(0, from), ...all.slice(to)].filter((each) => !isBlank(each));
  // 光写着的网址自己被改了一截，不再是原来那个网址；别的链接都得原样。
  const linkOf = ({ style }: Shown) => /(?:^|\t)a ([^\t]+)/.exec(style)?.[1];
  const edited = new Set<Shown>();
  for (let start = 0; start < all.length; start += 1) {
    const link = linkOf(all[start]!);
    let end = start + 1;
    while (link && end < all.length && linkOf(all[end]!) === link) end += 1;
    if (link && start < to && end > from && link.replace(/^http:\/\//, "") === all.slice(start, end).map(({ value }) => value).join("").replace(/^http:\/\//, "")) {
      for (const each of all.slice(start, end)) edited.add(each);
    }
    start = end - 1;
  }
  const unlinked = (style: string) => style.split("\t").filter((each) => !each.startsWith("a ")).join();
  // 引着脚注的地方删光了，定义还在原文里，只是不画：补一处引用让它画出来。
  const isNote = ({ value }: Shown) => value.startsWith("角标 ");
  const drawnNow = shown(made.result);
  // 待办的字删光了，没选中的勾留着，Markdown 里空的待办只能画成 `[ ]`。
  const visible = drawnNow.some(isNote) || !all.some(isNote) || !made.result.includes("[^a]:") ? drawnNow : shown(`${made.result}\n\n[^a]`).filter((each) => !isNote(each));
  if (made.result.includes("- [ ] \n") || made.result.endsWith("- [ ] ")) for (let at; (at = visible.findIndex(({ value }, index) => value === "[" && !visible[index + 1]?.value.trim() && visible[index + 2]?.value === "]")) >= 0;) visible.splice(at, 3);
  if (/[ΩΨ]/.test(text) && !visible.some(({ value }) => TYPED.test(value))) return `${JSON.stringify(source)}\n新写的「${text}」没画出来：${JSON.stringify(made.result)}`;
  // 新写的一整截（Ω 到 Ψ）拿掉。
  const typedTo = visible.findLastIndex(({ value }) => TYPED.test(value));
  const typedFrom = visible.findIndex(({ value }) => TYPED.test(value));
  const left = visible.filter((each, index) => !isBlank(each) && (typedFrom < 0 || index < typedFrom || index > typedTo));
  const describe = (list: Shown[]) => list.map(({ value, style, block }) => `${value}〔${style}${block}〕`).join(" ");
  const equal = (list: Shown[]) => list.length === rest.length && list.every(({ value, style }, index) => value === rest[index]!.value && (edited.has(rest[index]!) ? unlinked(style) === unlinked(rest[index]!.style) : style === rest[index]!.style))
    // 只在一块里改，谁的标题、列表、引用都不该变。
    && (new Set(all.slice(from, to).map(({ leaf }) => leaf)).size > 1 || list.every(({ block }, index) => block === rest[index]!.block));
  // 新写的是标点时，跟正文里的分不出来：去掉其中一个，剩下的得跟没选中的一模一样。
  const drawn = equal(left) || (/^[!-/:-@[-`{-~]$/.test(text) && left.some(({ value }, index) => value === text && equal(left.toSpliced(index, 1))));
  return drawn ? null : `${JSON.stringify(source)}\n选「${all.slice(from, to).map(glyph).join("")}」换成「${text}」之后是：\n${JSON.stringify(made.result)}\n该留下 ${describe(rest)}\n画出来 ${describe(left)}`;
}

const SAMPLE = [
  "# 标题 **粗的** 尾", "a&amp;b **bold *both* word** and `code` x", "看 [链接 *斜* 字](https://e.com/p) 后 ~~划掉~~ k[^a]",
  "图 **![甲](a.png)字** 尾", "> 引用一\n> 引用 **二二** 尾", "[^a]: 脚注 **注粗** 字", "- 甲 [名字][r]\n- 乙 **丙丁**\n  - 戊", "[r]: https://r.com",
  "```js\nfoo = 1\n  bar\n```", "| 格 | **粗格** |\n| --- | --- |\n| `c` | ![乙](b.png)末 |", "最后 *一段* 了",
].join("\n\n");
let checked = 0;
let declined = 0;
const check = (source: string, from: number, to: number, text: string, all: Shown[]) => {
  const wrong = mismatch(source, from, to, text, all);
  if (wrong) assert.fail(wrong);
  checked += 1;
  if (wrong === undefined) declined += 1;
};
const sample = shown(SAMPLE);
for (let from = 0; from < sample.length; from += 1) {
  for (let to = from + 1; to <= sample.length; to += 1 + (to - from > 12 ? 6 : 0)) {
    for (const text of ["", "Ω"]) check(SAMPLE, from, to, text, sample);
  }
}
assert.equal(declined, 0, "寻常的写法都改得成");

// 单敲一个标点：旁边正好有落单的记号，配上对就把没选中的图片、字吃进去了。每个标点、每段选区都来一遍。
const MARKS = [..."!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~"];
for (const source of [
  "foo ![KEEP](/pic.svg)` tail", "foo bar` tail", "a b* c *d* e_ f", "x **粗` 体** ~~y~ z", "a b](/e) c", "看 https://e.com 后 www.f.com 尾", "<https://e.com/x> a", "一 [r] 二\n\n[r]: https://r.com",
  "a b> c &amp; d;", "- a b\n- c` d", "> a b\n> c* d", "| a b | c` d |\n| - | - |\n| *e* | f |", "k[^a] b] c\n\n[^a]: 注 d` e",
]) {
  const all = shown(source);
  for (let from = 0; from < all.length; from += 1) {
    for (let to = from + 1; to <= all.length; to += to - from > 6 ? 5 : 1) for (const mark of MARKS) check(source, from, to, mark, all);
  }
}
assert.equal(declined, 0, "单敲一个标点都改得成");

// 固定的种子：每次都是同一批，坏了能照样再跑出来。
let seed = 20261224;
const random = (below: number) => {
  seed = (seed + 0x6d2b79f5) | 0;
  let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
  return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
};
const choose = <Value,>(list: Value[]): Value => list[random(list.length)]!;
const word = () => choose(["ab", "中文", "x", "句子。", "(z)", "é", "a - b", "1. c", "注意：", "😀", "b`", "*c", "d_", "[e", "f]", "~g", "<h"]);
const inline = (used = ""): string => {
  const wrap = (mark: string) => (used.length > 4 || used.includes(mark[0]!) ? word() : `${mark}${inline(used + mark)}${mark}`);
  return choose([
    word, word, () => `${word()} ${word()}`, () => wrap("**"), () => wrap("_"), () => wrap("~~"), () => `\`c${word()}\``,
    () => (used.includes("L") ? word() : `[${inline(`${used}L`)}](https://e.com/p)`), () => (used.includes("L") ? word() : "[r]"),
    () => (used.includes("L") ? word() : `[${word()}][r]`), () => `![k](${choose(["a", "b"])}.png)`, () => "k[^a]", () => "a&amp;b", () => "\\*q",
  ])();
};
const line = () => Array.from({ length: 1 + random(4) }, () => inline()).join(" ");
const block = () => choose([
  line, line, () => `# ${line()}`, () => `- ${line()}\n- [ ] ${line()}\n  - ${line()}`, () => `> ${line()}\n> ${line()}`, () => `${line()}\n${line()}`,
  () => `\`\`\`js\n${word()} = 1\n  ${word()}\n\`\`\``, () => `| ${inline()} | ${word()} |\n| --- | --- |\n| ${word()} | ${inline()} |`, () => "---",
])();
const rounds = Number(process.argv[2] ?? 1200);
declined = 0;
for (let round = 0; round < rounds; round += 1) {
  // 头一行总引着脚注，它才画得出来。
  const source = `k[^a] 头\n\n${Array.from({ length: 1 + random(3) }, block).join("\n\n")}\n\n[^a]: ${line()}\n\n[r]: https://r.com\n\n${line()}`;
  const all = shown(source);
  const from = 3 + random(all.length - 3);
  check(source, from, from + 1 + random(all.length - from), choose(["", "", "Ω", "Ω ", "Ω`Ψ", " Ω\n\nΨ", choose(MARKS), choose(MARKS)]), all);
}
assert.ok(declined <= rounds / 100, `交回给人自己改的太多了：${declined} / ${rounds}`);
console.log(`markdown edit test passed (${checked} edits, ${declined} of the ${rounds} random ones left to the source view)`);
