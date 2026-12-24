// 在渲染好的正文上选中一段，打字、删除、粘贴时原文该怎么改。
//
// 屏幕上连着的一段，在原文里不一定连着：脚注画在文末、写在中间；链接的定义压根不画出来；选到一半的粗体，
// 另一半还要靠那对 `**`。把它压成「从第几个字到第几个字」交给输入框，夹在中间没选中的就一起没了。所以按语法树
// 算：**只动选中的字，没选中的一个不少，留下来的记号仍然成对。**

import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { remarkSourceOffsets, type SourceSelection, type Span } from "./markdownSourceMap.ts";
import type { MarkdownNode } from "./markdownText.ts";

/** 把 [from, to) 换成 `insert`，光标停在 `caret`。 */
export type SourceEdit = { from: number; to: number; insert: string; caret: number };

type Mark = { type: string; from: number; to: number; open: Span; close: Span; loose: boolean };

/** 整块都选中了的代码块、表格、脚注。 */
type Solid = { type: string; range: Span };

/** 靠两边挨着什么字才算数的记号：挨着空白、标点就可能不成对。 */
const FLANKED = new Set(["strong", "emphasis", "delete"]);
const MARKED = new Set([...FLANKED, "link", "linkReference", "inlineCode"]);

const isBlank = (char: string) => !char || /\s/.test(char);
const isPunctuation = (char: string) => /[\p{P}\p{S}]/u.test(char);

/** 记号的内侧、外侧各挨着这个字时，还认不认（CommonMark 的 flanking 规则）。 */
const holds = (marker: string, inside: string, outside: string) => {
  if (isBlank(inside)) return false;
  if (marker === "_") return isBlank(outside) || isPunctuation(outside);
  return !isPunctuation(inside) || isBlank(outside) || isPunctuation(outside);
};

function parseSource(source: string) {
  const tree = fromMarkdown(source, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }) as MarkdownNode;
  remarkSourceOffsets()(tree, { toString: () => source });
  return tree;
}

const rangeOf = (node: MarkdownNode): Span | null => (
  node.position ? [node.position.start.offset!, node.position.end.offset!] : null
);

function markOf(node: MarkdownNode & { referenceType?: string }): Mark | null {
  const range = rangeOf(node);
  if (!range || !MARKED.has(node.type)) return null;
  const [from, to] = range;
  const inner = node.type === "inlineCode"
    ? node.data?.offsets && [node.data.offsets[0]!, node.data.offsets.at(-1)!]
    : node.children?.length && [node.children[0]!.position?.start.offset ?? from, node.children.at(-1)!.position?.end.offset ?? to];
  if (!inner) return null;
  // 只写了名字的引用链接，名字改一半就对不上定义了。
  const loose = node.type === "linkReference" && node.referenceType !== "full";
  return { type: node.type, from, to, open: [from, inner[0]!], close: [inner[1]!, to], loose };
}

export function replaceSelection(source: string, { spans, first }: SourceSelection, text: string): SourceEdit {
  const tree = parseSource(source);
  const picked = new Uint8Array(source.length + 1);
  for (const [from, to] of spans) picked.fill(1, from, to);
  // 看得见却没选中的字（连同不画出来的链接定义）；`left[i]` 是前 i 个里有几个。
  const kept = new Uint8Array(source.length + 1);
  const nodes: { node: MarkdownNode & { identifier?: string }; range: Span }[] = [];
  const marks: Mark[] = [];
  const collect = (node: MarkdownNode) => {
    const range = rangeOf(node);
    const offsets = node.data?.offsets;
    if (offsets) for (let at = offsets[0]!; at < offsets.at(-1)!; at += 1) if (!picked[at]) kept[at] = 1;
    if (range && node.type === "definition") kept.fill(1, ...range);
    node.children?.forEach(collect);
    if (range) nodes.push({ node, range });
    const mark = markOf(node);
    if (mark) marks.push(mark);
  };
  collect(tree);
  // 段内的换行画成 <br>，不算选中的字；前后两个字都选中了，它就在选区里。
  let within = false;
  let breaks: number[] = [];
  for (let at = 0; at < source.length; at += 1) {
    if (kept[at] && source[at] === "\n") breaks.push(at);
    else if (kept[at] || picked[at]) {
      if (within && picked[at]) for (const lineEnd of breaks) [picked[lineEnd], kept[lineEnd]] = [1, 0];
      within = !!picked[at];
      breaks = [];
    }
  }
  const left = new Uint32Array(source.length + 2);
  for (let at = 0; at <= source.length; at += 1) left[at + 1] = left[at]! + kept[at]!;
  const isWhole = ([from, to]: Span) => left[to] === left[from];
  const touched = ([from, to]: Span) => picked.subarray(from, to).includes(1);

  // 代码块、表格的格子、脚注：只选了一部分时，里外不能并成一段，各删各的。
  const cell = new Uint32Array(source.length + 1);
  const solid: Solid[] = [];
  const isolate = (range: Span) => cell.fill(range[0] + 1, ...range);
  for (const { node, range } of nodes) {
    if (!["code", "table", "footnoteDefinition"].includes(node.type) || !touched(range)) continue;
    if (node.type !== "footnoteDefinition" && isWhole(range)) solid.push({ type: node.type, range });
    else if (node.type !== "table") isolate(range);
    else node.children!.flatMap((row) => row.children ?? []).map(rangeOf).forEach((range) => range && isolate(range));
  }

  const groups: Span[] = [];
  let open = false;
  for (let at = 0; at < source.length; at += 1) {
    if (kept[at]) open = false;
    if (!picked[at]) continue;
    const last = groups.at(-1);
    if (open && last && cell[last[0]] === cell[at]) last[1] = at + 1;
    else groups.push([at, at + 1]);
    open = true;
  }

  // 脚注的字全选了，正文里还引着它的：定义留个空的，不然引用变成一串方括号。
  const isCited = (identifier?: string) => nodes.some(({ node, range: [from, to] }) => (
    node.type === "footnoteReference" && node.identifier === identifier && !groups.some((group) => group[0] <= from && group[1] >= to)
  ));
  for (const { node, range } of nodes) {
    if (node.type === "footnoteDefinition" && touched(range) && isWhole(range) && !isCited(node.identifier)) solid.push({ type: node.type, range });
  }

  const home = Math.max(0, groups.findIndex(([from, to]) => first[0] >= from && first[0] < to));
  const edits = groups.map((group, index) => editGroup(source, group, marks, solid, isWhole, index === home ? text : ""));
  let insert = "";
  let caret = 0;
  const from = edits[0]!.from;
  edits.forEach((edit, index) => {
    if (index) insert += source.slice(edits[index - 1]!.to, edit.from);
    if (index === home) caret = from + insert.length + edit.caret;
    insert += edit.insert;
  });
  return { from, to: edits.at(-1)!.to, insert, caret };
}

/** 一段连着的：中间全删，两头跨着的记号补齐。`caret` 从 `insert` 开头算起。 */
function editGroup(source: string, [start, end]: Span, marks: Mark[], solid: Solid[], isWhole: (range: Span) => boolean, text: string): SourceEdit {
  const joins = (left: Mark, right: Mark) => (
    (FLANKED.has(left.type) || left.type === "inlineCode") && left.type === right.type
    && source.slice(...left.open) === source.slice(...right.open)
  );
  const pairs = (mark: Mark, inside: string, outside: string) => (
    !mark.loose && (!FLANKED.has(mark.type) || holds(source[mark.from]!, inside, outside))
  );
  let from = start;
  let to = end;
  // 整个选中的：选区还伸到它外面，记号跟着走；正好就是它，删除时跟着走，换成别的字时留着，还是粗体。
  for (const mark of marks) {
    if (mark.to <= from || mark.from >= to || !isWhole([mark.from, mark.to])) continue;
    if (mark.from < from && mark.to > to && text && !mark.loose) continue;
    from = Math.min(from, mark.from);
    to = Math.max(to, mark.to);
  }
  for (const { type, range: [solidFrom, solidTo] } of solid) {
    if (solidTo <= from || solidFrom >= to) continue;
    // 代码块里的字换成别的，还是代码块；表格一个格子都不剩，就没有表格了。
    if (solidFrom < from && solidTo > to && text && type === "code") continue;
    from = Math.min(from, solidFrom);
    to = Math.max(to, solidTo);
  }

  // 选到了换行：下一行开头的引用号、缩进是跟着这个换行来的。
  if (source[to - 1] === "\n") to += /^[ \t>]*/.exec(source.slice(to))![0].length;

  for (const mark of marks) {
    if (text || !FLANKED.has(mark.type) || mark.from >= from || mark.to <= to) continue;
    // 删到贴着记号里侧、记号认不出来了（`**粗 体**` 删掉「体」）：当成跨着它的来补。
    if (from === mark.open[1] && !holds(source[mark.from]!, source[to]!, source[mark.from - 1] ?? "")) from = mark.from;
    else if (to === mark.close[0] && !holds(source[mark.from]!, source[from - 1]!, source[mark.to] ?? "")) to = mark.to;
  }
  // 两头是同一种样式（`**a** **b**` 删掉空格）：记号贴在一起就不成对了，把挨着的也算进来，下面并成一段。
  const before = marks.findLast((mark) => mark.from < from && (mark.to === from ? !text : mark.to > from && mark.to <= to));
  const after = marks.findLast((mark) => mark.to > to && mark.from >= from && mark.from <= to);
  if (before && after && joins(before, after)) {
    if (before.to === from) from = before.close[0];
    if (after.from === to) to = after.open[1];
  }

  const around = marks.filter((mark) => mark.loose && mark.from < from && mark.to > to);
  // 只选了一部分的：左边跨着的补收尾（从里到外），右边跨着的补开头（从外到里）。marks 是先里后外。
  let closing = marks.filter((mark) => mark.from < from && mark.to > from && mark.to <= to);
  let opening = marks.filter((mark) => mark.from >= from && mark.from < to && mark.to > to).reverse();
  // 样式跨不过空行：贴进来好几段的，写在两边的记号中间，不写进样式里。
  const apart = closing.length > 0 && /\n[ \t]*\n/.test(text);
  let head = apart ? "" : text;
  let tail = "";
  // 记号里侧不能是空白：挪到外侧去。
  let space = "";
  if (closing.some((mark) => FLANKED.has(mark.type))) {
    space = /\s*$/.exec(head || source.slice(closing[0]!.open[1], from))![0];
    if (head) head = head.slice(0, head.length - space.length);
    else from -= space.length;
  }
  if (apart) space += text;
  // 刚写的字有一截挪到了记号外面，光标跟着过去。
  const outside = space.length;
  if (opening.some((mark) => FLANKED.has(mark.type))) {
    const blank = /^\s*/.exec(source.slice(to, opening.at(-1)!.close[0]))![0];
    space += blank;
    to += blank.length;
  }

  // 收尾紧跟着同一种样式的开头：不收也不开，本来就是一段。
  while (!space && closing.length && opening.length && joins(closing.at(-1)!, opening[0]!)) {
    closing = closing.slice(0, -1);
    opening = opening.slice(1);
  }

  // 补了也不成对的（夹在标点和字中间）就整个去掉这层样式，不留半对星号。去掉一层，挨着的字就变了，得重看。
  const dropClose = around.slice();
  const dropOpen = around.slice();
  for (let settled = false; !settled;) {
    const inner = head.at(-1) ?? source[from - 1] ?? "";
    const nextTo = space[0] ?? (opening.length ? source[opening[0]!.from]! : source[to] ?? "");
    const previousTo = space.at(-1) ?? (closing.length ? source[closing.at(-1)!.to - 1]! : inner);
    // 里侧是更里一层的记号，没有就是正文；外侧同理。
    const badClose = closing.find((mark, index) => !pairs(
      mark,
      index ? source[closing[index - 1]!.to - 1]! : inner,
      closing[index + 1] ? source[closing[index + 1]!.close[0]]! : nextTo,
    ));
    const badOpen = opening.find((mark, index) => !pairs(
      mark,
      opening[index + 1] ? source[opening[index + 1]!.from]! : source[to] ?? "",
      index ? source[opening[index - 1]!.open[1] - 1]! : previousTo,
    ));
    settled = !badClose && !badOpen;
    if (badClose) dropClose.push(badClose);
    if (badOpen) dropOpen.push(badOpen);
    closing = closing.filter((mark) => mark !== badClose);
    opening = opening.filter((mark) => mark !== badOpen);
  }
  const without = (range: Span, holes: Span[]) => holes
    .sort((a, b) => b[0] - a[0])
    .reduce((result, [holeFrom, holeTo]) => result.slice(0, holeFrom - range[0]) + result.slice(holeTo - range[0]), source.slice(...range));
  if (dropClose.length) {
    const outer = Math.min(...dropClose.map((mark) => mark.from));
    head = without([outer, from], dropClose.map((mark) => mark.open)) + head;
    from = outer;
  }
  if (dropOpen.length) {
    const outer = Math.max(...dropOpen.map((mark) => mark.to));
    tail = without([to, outer], dropOpen.map((mark) => mark.close));
    to = outer;
  }
  const written = head + closing.map((mark) => source.slice(...mark.close)).join("");
  return {
    from,
    to,
    insert: written + space + opening.map((mark) => source.slice(...mark.open)).join("") + tail,
    caret: text && outside ? written.length + outside : head.length,
  };
}
