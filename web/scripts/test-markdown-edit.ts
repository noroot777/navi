import assert from "node:assert/strict";
import { replaceSelection } from "../src/components/markdownEdit.ts";
import { remarkSourceOffsets, type Span } from "../src/components/markdownSourceMap.ts";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import type { MarkdownNode } from "../src/components/markdownText.ts";

// 选中渲染好的字，改的是原文：**只动选中的字，没选中的一个不少，留下来的记号仍然成对。**
// ① 逐条写死的例子；② 一篇各种写法都有的样本，任意起止都选一遍，删掉、换成别的字，重新解析后对账。

type Char = { char: string; span: Span };

/** 画出来的每个字和它的原文位置，按屏幕上的先后：脚注在文末。 */
function visible(source: string): Char[] {
  const tree = fromMarkdown(source, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }) as MarkdownNode;
  remarkSourceOffsets()(tree, { toString: () => source });
  const [body, notes]: [Char[], Char[]] = [[], []];
  const walk = (node: MarkdownNode, into: Char[]) => {
    const own = node.type === "footnoteDefinition" ? notes : into;
    const offsets = node.data?.offsets;
    if (offsets) for (let at = 0; at < node.value!.length; at += 1) own.push({ char: node.value![at]!, span: [offsets[at]!, offsets[at + 1]!] });
    node.children?.forEach((child) => walk(child, own));
  };
  walk(tree, body);
  return [...body, ...notes];
}

/** `picked` 是屏幕上连着的那一段。 */
function edit(source: string, picked: string, text: string): string {
  const chars = visible(source);
  const at = chars.map(({ char }) => char).join("").indexOf(picked);
  assert.ok(at >= 0, `「${picked}」在画出来的字里`);
  const spans = chars.slice(at, at + picked.length).map(({ span }) => span);
  const { from, to, insert, caret } = replaceSelection(source, { spans, first: spans[0]! }, text);
  const result = source.slice(0, from) + insert + source.slice(to);
  if (text) assert.ok(result.slice(0, caret).replace(/\*/g, "").endsWith(text), `光标停在刚写的字后面：${result}`);
  return result;
}

const FOOTNOTE = "Start[^a] end.\n\nMIDDLE important.\n\n[^a]: DEF\n\nTAIL KEEP";
for (const [source, picked, text, expected] of [
  // 脚注画在文末，写在中间：选正文时它没选中。
  [FOOTNOTE, "MIDDLE important.TAIL KEEP", "", "Start[^a] end.\n\n\n\n[^a]: DEF\n\n"],
  [FOOTNOTE, "MIDDLE important.TAIL KEEP", "Z", "Start[^a] end.\n\nZ\n\n[^a]: DEF\n\n"],
  ["看 [这里][r]\n\n前一段\n\n[r]: https://r.com\n\n后一段", "前一段后一", "", "看 [这里][r]\n\n\n\n[r]: https://r.com\n\n段"],
  // 只选了一部分的样式，另一半还是那个样式。
  ["before **boldword** after", "before bold", "", "**word** after"],
  ["before **boldword** after", "word after", "", "before **bold**"],
  ["before **boldword** after", "before bold", "Z", "Z**word** after"],
  ["前 *斜体字* 后", "体字 后", "", "前 *斜*"],
  ["前 [链接字](https://e.com) 后", "前 链", "", "[接字](https://e.com) 后"],
  ["前 `代码字` 后", "码字 后", "", "前 `代`"],
  ["前 ~~划掉字~~ 后", "前 划", "", "~~掉字~~ 后"],
  ["**甲乙** 中 **丙丁**", "乙 中 丙", "", "**甲丁**"],
  // 整个选中：删掉时记号一起走，换成别的字时样式留着。
  ["前 **粗体** 后", "粗体", "", "前  后"],
  ["前 **粗体** 后", "粗体", "Z", "前 **Z** 后"],
  ["前 **粗体** 后", " 粗体 ", "Z", "前Z后"],
  // 记号挨着空白就不认：空白挪到外面，不丢。
  ["**one two** x", "two", "", "**one**  x"],
  ["**one two** x", "two x", "", "**one** "],
  ["**a** **b**", " ", "", "**ab**"],
  ["**one two** x", "two", "Z ", "**one Z ** x"],
  ["**one two** x", "two x", "Z ", "**one Z** "],
  ["**one two** x", " two x", "贴一\n\n贴二", "**one**贴一\n\n贴二"],
  // 脚注的字全选了：正文还引着就留个空定义，引用也选进去了才一起删。
  ["甲[^a] 乙\n\n[^a]: 注", "乙注", "", "甲[^a] \n\n[^a]: "],
  ["甲[^a] 乙丙\n\n[^a]: 注", "甲 乙丙注", "", "\n\n"],
  // 块：各删各的，外壳留着。
  ["```js\none\ntwo\n```\n\n后面", "two后", "", "```js\none\n\n```\n\n面"],
  ["| 甲 | 乙 |\n| --- | --- |\n| 丙 | 丁 |", "乙丙", "", "| 甲 |  |\n| --- | --- |\n|  | 丁 |"],
  ["> 一\n> 二\n\n后", "一\n二", "", "> \n\n后"],
] as const) {
  assert.equal(edit(source, picked, text), expected, `${JSON.stringify(source)} 选「${picked}」换成「${text}」`);
}

const SAMPLE = [
  "# 标题 **粗的** 尾", "a&amp;b **bold *both* word** and `code` x", "看 [链接 *斜* 字](https://e.com/p) 后 ~~划掉~~ k[^a]",
  "> 引用一\n> 引用 **二二** 尾", "[^a]: 脚注 **注粗** 字", "- 甲 [名字][r]\n- 乙 **丙丁**\n  - 戊", "[r]: https://r.com",
  "```js\nfoo = 1\n  bar\n```", "| 格 | **粗格** |\n| --- | --- |\n| `c` | 末 |", "最后 *一段* 了",
].join("\n\n");
const chars = visible(SAMPLE);
const plain = (list: Char[]) => list.toSorted((a, b) => a.span[0] - b.span[0]).map(({ char }) => char).join("").replace(/\s/g, "");
let checked = 0;
for (let from = 0; from < chars.length; from += 1) {
  for (let to = from + 1; to <= chars.length; to += 1) {
    const spans = chars.slice(from, to).map(({ span }) => span);
    const rest = plain([...chars.slice(0, from), ...chars.slice(to)]);
    for (const text of ["", "Z"]) {
      const change = replaceSelection(SAMPLE, { spans, first: spans[0]! }, text);
      const result = SAMPLE.slice(0, change.from) + change.insert + SAMPLE.slice(change.to);
      const left = plain(visible(result)).replace("Z", "");
      assert.equal(left, rest, `选「${chars.slice(from, to).map(({ char }) => char).join("")}」换成「${text}」之后是：\n${result}`);
      checked += 1;
    }
  }
}
console.log(`markdown edit test passed (${checked} edits)`);
