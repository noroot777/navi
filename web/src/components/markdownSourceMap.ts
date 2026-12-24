// 渲染好的 Markdown 和它的原文之间，按字对应的那张表。给「点哪儿就从哪儿接着改」用：读的是渲染后的字，
// 改的是带记号的原文，两边差着 `#`、`**`、转义、实体、引用前缀、展开的制表符，光有 DOM 位置换不出原文位置。
//
// 位置取自 micromark 自己的记号流：哪个字从原文哪儿来，是分词器读到它的那一刻记下的，这里不拿渲染后的字
// 回头去猜。三步，都在解析这一次里做完：
//   · remarkSourceOffsets（最前）给每段文字记上位置，拼不出一模一样的字就不记；
//   · 中间拆文字的插件用 sliceText，字和位置一起切；
//   · remarkSourceMap（最后）写到 DOM 上，readSourceMap 只读。

import { parse, postprocess, preprocess } from "micromark";
import { gfm } from "micromark-extension-gfm";
import { decodeString } from "micromark-util-decode-string";
import type { MarkdownNode } from "./markdownText.ts";

type TokenizerEvent = ReturnType<typeof postprocess>[number];

/** 每种节点的字由哪些记号拼成（同 mdast-util-from-markdown 的编译表）。 */
const TOKENS: Record<string, Set<string>> = {
  text: new Set([
    "data", "characterEscapeValue", "characterReference", "lineEnding", "autolinkProtocol", "autolinkEmail",
    "literalAutolinkHttp", "literalAutolinkWww", "literalAutolinkEmail",
  ]),
  inlineCode: new Set(["codeTextData", "lineEnding"]),
  code: new Set(["codeFlowValue", "lineEnding"]),
  html: new Set(["htmlFlowData", "htmlTextData", "lineEnding"]),
};
const READ = new Set(Object.values(TOKENS).flatMap((types) => [...types]));

/** 分词器读出来的一个字：占原文的 [start, end)。 */
type Char = { value: string; start: number; end: number; token: string };

/** 一个记号读出来的字。制表符按列展开时，补出来的空格不占原文。 */
function charsOf(token: TokenizerEvent[1], context: TokenizerEvent[2]): Char[] {
  const start = token.start.offset;
  const end = token.end.offset;
  // 转义、实体整个算一个字：光标不能落到记号中间。
  if (token.type === "characterEscapeValue") {
    return [{ value: context.sliceSerialize(token), start: start - 1, end, token: token.type }];
  }
  if (token.type === "characterReference") {
    return decodeString(context.sliceSerialize(token)).split("").map((value) => ({ value, start, end, token: token.type }));
  }
  const chars: Char[] = [];
  let at = start;
  const add = (value: string, width: number) => {
    chars.push({ value, start: at, end: at + width, token: token.type });
    at += width;
  };
  let afterTab = false;
  for (const chunk of context.sliceStream(token)) {
    // 制表符占的其余几列：跟在制表符后面的已经算在它里面，单独露头的画成空格。
    if (chunk === -1 && afterTab) continue;
    if (typeof chunk === "string") for (let index = 0; index < chunk.length; index += 1) add(chunk[index]!, 1);
    else if (chunk === -2) add("\t", 1);
    else if (chunk === -1) add(" ", 0);
    else if (chunk !== null) add(chunk < 0 ? "\n" : String.fromCharCode(chunk), 1);
    afterTab = chunk === -2;
  }
  return chars;
}

function readChars(source: string): Char[] {
  const events = postprocess(parse({ extensions: [gfm()] }).document().write(preprocess()(source, undefined, true)));
  return events.flatMap(([kind, token, context]) => (
    kind === "exit" && READ.has(token.type) ? charsOf(token, context) : []
  ));
}

const joined = (chars: Char[]) => chars.map((char) => char.value).join("");

/** 编译时在拼好的字上又动的那几下：代码块去掉头尾的换行，表格里的行内代码把 `\|` 还原成 `|`。 */
function compiled(node: MarkdownNode, chars: Char[], source: string): Char[] {
  if (node.type === "code") {
    const fenced = "`~".includes(source[node.position!.start.offset!]!);
    const from = fenced && chars[0]?.value === "\n" ? 1 : 0;
    return chars.slice(from, chars.length > from && chars.at(-1)!.value === "\n" ? -1 : undefined);
  }
  if (node.type === "inlineCode" && joined(chars) !== node.value) {
    return chars.filter((char, index) => char.value !== "\\" || chars[index + 1]?.value !== "|");
  }
  return chars;
}

function record(leaves: MarkdownNode[], chars: Char[]): void {
  if (!chars.length || joined(chars) !== leaves.map((leaf) => leaf.value).join("")) return;
  let from = 0;
  for (const leaf of leaves) {
    const own = chars.slice(from, from + leaf.value!.length);
    from += own.length;
    if (own.length) leaf.data = { ...leaf.data, offsets: [...own.map((char) => char.start), own.at(-1)!.end] };
  }
}

const textLeaves = (node: MarkdownNode): MarkdownNode[] => (
  node.type === "text" ? [node] : (node.children ?? []).flatMap(textLeaves)
);

/** 必须排在会拆文字的插件前面：它按节点在原文里的起止去取字。 */
export const remarkSourceOffsets = () => (tree: MarkdownNode, file: { toString(): string }): void => {
  const source = String(file);
  const chars = readChars(source);
  const between = (type: string, start: number, end: number) => {
    let low = 0;
    for (let high = chars.length; low < high;) {
      const middle = (low + high) >> 1;
      if (chars[middle]!.start < start) low = middle + 1;
      else high = middle;
    }
    const found: Char[] = [];
    for (; low < chars.length && chars[low]!.start < end; low += 1) {
      if (TOKENS[type]!.has(chars[low]!.token)) found.push(chars[low]!);
    }
    return found;
  };
  const visit = (parent: MarkdownNode) => {
    const children = parent.children ?? [];
    for (let index = 0; index < children.length; index += 1) {
      const child = children[index]!;
      if (child.position) {
        if (child.type in TOKENS) {
          record([child], compiled(child, between(child.type, child.position.start.offset!, child.position.end.offset!), source));
        }
        visit(child);
        continue;
      }
      // 补认出来的网址、邮箱把一段文字拆成了几个不带位置的节点：它们合起来就是前后两个节点之间的那些字。
      const from = index;
      while (index + 1 < children.length && !children[index + 1]!.position) index += 1;
      const start = children[from - 1]?.position?.end.offset ?? parent.position?.start.offset;
      const end = children[index + 1]?.position?.start.offset ?? parent.position?.end.offset;
      if (start !== undefined && end !== undefined) {
        record(children.slice(from, index + 1).flatMap(textLeaves), between("text", start, end));
      }
    }
  };
  visit(tree);
};

/** 原文里 [from, to) 这一段。 */
export type Span = [from: number, to: number];

/** 选中的那些字在原文里的各段；`first` 是屏幕上最靠前的那一段，新写的字落在那儿。 */
export type SourceSelection = { spans: Span[]; first: Span };

/** 只记不连续的地方：`第几个字:原文位置`。 */
const encode = (offsets: number[]) => offsets
  .flatMap((at, index) => (index && at === offsets[index - 1]! + 1 ? [] : [`${index}:${at}`]))
  .join(" ");

const span = (properties: Record<string, string>, child: MarkdownNode): MarkdownNode => (
  { type: "sourceText", data: { hName: "span", hProperties: properties }, children: [child] }
);

const OBJECTS = new Set(["image", "imageReference", "footnoteReference"]);

/** 必须排在最后：写下去的是拆完之后每一段的位置。 */
export const remarkSourceMap = () => function write(node: MarkdownNode): void {
  node.children = node.children?.map((child, index) => {
    write(child);
    const { start, end } = child.position ?? {};
    // 图片、脚注角标没有字，选没选中看整个。
    if (OBJECTS.has(child.type) && start && end) return span({ dataSourceObject: `${start.offset}:${end.offset}` }, child);
    return writeOffsets(node, child, index);
  });
};

function writeOffsets(node: MarkdownNode, child: MarkdownNode, index: number): MarkdownNode {
  let { value = "", data } = child;
  if (!data?.offsets) return child;
  let { offsets } = data;
  if (child.type !== "text" && child.type !== "html") {
    child.data = { ...data, hProperties: { ...data.hProperties, dataSourceMap: encode(offsets) } };
    return child;
  }
  // 换行后面的空白，转成 HTML 时会去掉。
  if (node.children![index - 1]?.type === "break") {
    const blank = /^[ \t]*/.exec(value)![0].length;
    value = value.slice(blank);
    offsets = offsets.slice(blank);
  }
  return span({ dataSourceMap: encode(offsets) }, { ...child, value });
}

/** 画出来的一段文字，和它每个字在原文里的位置。 */
type Run = { node: Text; offsets: number[] };

function readRuns(root: Element): Run[] {
  const runs: Run[] = [];
  for (const element of root.querySelectorAll<HTMLElement>("[data-source-map]")) {
    const pieces = element.dataset.sourceMap!.split(" ").map((piece) => piece.split(":").map(Number) as [number, number]);
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    // 字和断点都是从前往后排的，并着走一遍就够。
    let piece = 0;
    const offsetOf = (index: number) => {
      while (piece + 1 < pieces.length && pieces[piece + 1]![0] <= index) piece += 1;
      return pieces[piece]![1] + index - pieces[piece]![0];
    };
    for (let index = 0; walker.nextNode();) {
      const node = walker.currentNode as Text;
      const from = index;
      runs.push({ node, offsets: Array.from({ length: node.length + 1 }, (_, char) => offsetOf(from + char)) });
      index += node.length;
    }
  }
  return runs;
}

function caretFromPoint(x: number, y: number): { node: Node; offset: number } | null {
  if (document.caretPositionFromPoint) {
    const caret = document.caretPositionFromPoint(x, y);
    return caret && { node: caret.offsetNode, offset: caret.offset };
  }
  const range = document.caretRangeFromPoint?.(x, y);
  return range ? { node: range.startContainer, offset: range.startOffset } : null;
}

const rectOf = (node: Text, from: number, to: number): DOMRect => {
  const range = document.createRange();
  range.setStart(node, from);
  range.setEnd(node, to);
  return range.getBoundingClientRect();
};

/** 有从右往左写的字（或指定方向的控制符）时才用得着量。 */
const RTL = /[\u0590-\u08ff\u200f\u202b\u202e\u2067\ufb1d-\ufdff\ufe70-\ufefc\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]/u;

/**
 * 这个字是不是从右往左写的。
 *
 * 标点、空格、数字往哪边写，要看整段里前后的字，隔着粗体、链接也算；只有一个字时连邻居都没有。所以不自己推，
 * 让浏览器排一遍：照样摆一份看不见的，把这个字写两遍，第二个在左边就是从右往左。
 */
function isLeftward(node: Text, from: number, to: number): boolean {
  let block = node.parentElement!;
  while (getComputedStyle(block).display.startsWith("inline") && block.parentElement) block = block.parentElement;
  if (!RTL.test(block.textContent!)) return false;
  const path: number[] = [];
  for (let at: Node = node; at !== block; at = at.parentNode!) path.unshift([...at.parentNode!.childNodes].indexOf(at as ChildNode));
  const copy = block.cloneNode(true) as HTMLElement;
  Object.assign(copy.style, { position: "absolute", visibility: "hidden", whiteSpace: "pre", width: "max-content" });
  const twin = path.reduce<Node>((at, index) => at.childNodes[index]!, copy) as Text;
  twin.insertData(to, node.data.slice(from, to));
  block.after(copy);
  const leftward = rectOf(twin, to, to + to - from).left < rectOf(twin, from, to).left;
  copy.remove();
  return leftward;
}

export type CaretBox = { left: number; top: number; height: number };

type Picked = { node: Node; span: Span };

type Glyph = { run: Run; char: number; box: DOMRect };

/** 跟这个位置画在同一行上的那些字。 */
function rowAround(runs: Run[], index: number, offset: number, y: number): Glyph[] {
  const collect = (step: 1 | -1, row: Glyph[], line: DOMRect | null) => {
    let char = step > 0 ? offset : offset - 1;
    for (let at = index; at >= 0 && at < runs.length; at += step) {
      const run = runs[at]!;
      if (at !== index) char = step > 0 ? 0 : run.node.length - 1;
      for (; char >= 0 && char < run.node.length; char += step) {
        if (run.node.data[char] === "\n") continue;
        const box = rectOf(run.node, char, char + 1);
        if (!box.height) continue;
        const middle = box.top + box.height / 2;
        line ??= box;
        if (middle < line.top || middle > line.bottom) return row;
        row.push({ run, char, box });
      }
    }
    return row;
  };
  // 折行处前后两个字分在两行上，取指针压着的那一行。
  const [before, after] = [collect(-1, [], null), collect(1, [], null)];
  const away = (row: Glyph[]) => (row[0] ? Math.max(row[0].box.top - y, y - row[0].box.bottom, 0) : Infinity);
  if (!before[0] || !after[0]) return [...before, ...after];
  const middle = after[0].box.top + after[0].box.height / 2;
  if (middle >= before[0].box.top && middle <= before[0].box.bottom) return [...before, ...after];
  return away(before) < away(after) ? before : after;
}

export type SourceMap = ReturnType<typeof readSourceMap>;

/** 整份展开一次，同一份正文、同一批 DOM 上反复查。 */
export function readSourceMap(root: Element, source: string) {
  const runs = readRuns(root);
  /** 离原文这个位置最近的那个画出来的字；`after` 说它在这个位置后面还是前面。 */
  const glyphAt = (offset: number): { node: Text; char: number; after: boolean } | null => {
    const lineStart = source.lastIndexOf("\n", offset - 1) + 1;
    const nextBreak = source.indexOf("\n", offset);
    const lineEnd = nextBreak < 0 ? source.length : nextBreak;
    let best: { node: Text; char: number; cost: number; after: boolean } | null = null;
    for (const { node, offsets } of runs) {
      for (let char = 0; char < node.length; char += 1) {
        if (node.data[char] === "\n") continue;
        const at = offsets[char]!;
        const after = at >= offset;
        // 先认同一行的字：停在行尾、行首记号前面时，隔着换行的邻居可能更近，却是另一行。
        const cost = (after ? at - offset : offset - at - 1) + (at >= lineStart && at <= lineEnd ? 0 : source.length);
        // 一样近时取后面的字；展开制表符补出来的空格和它后面那个字同一个位置，光标贴着字。
        if (!best || cost < best.cost || (after && cost === best.cost)) best = { node, char, cost, after };
      }
    }
    return best;
  };
  return {
    /** 展开时的那些文字节点还在不在页面上。 */
    isLive: () => runs.every(({ node }) => root.contains(node)),
    /** 屏幕上选中的这一段是原文里的哪几段；里面没有一个来自原文的字时是 null。 */
    selectionOf(range: Range): SourceSelection | null {
      const texts = runs.flatMap(({ node, offsets }): Picked[] => {
        if (!range.intersectsNode(node)) return [];
        const from = offsets[node === range.startContainer ? range.startOffset : 0]!;
        const to = offsets[node === range.endContainer ? range.endOffset : node.length]!;
        return from < to ? [{ node, span: [from, to] }] : [];
      });
      const objects = [...root.querySelectorAll<HTMLElement>("[data-source-object]")].flatMap((node): Picked[] => {
        // 整个在里面才算：选区只是挨着它，不算选中了它。
        const whole = document.createRange();
        whole.selectNodeContents(node);
        const inside = range.compareBoundaryPoints(Range.START_TO_START, whole) <= 0 && range.compareBoundaryPoints(Range.END_TO_END, whole) >= 0;
        return inside ? [{ node, span: node.dataset.sourceObject!.split(":").map(Number) as Span }] : [];
      });
      const picked = [...texts, ...objects].sort((a, b) => (a.node.compareDocumentPosition(b.node) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
      return picked[0] ? { spans: picked.map(({ span }) => span), first: picked[0].span } : null;
    },
    /**
     * 点在屏幕上这一点，光标落在原文第几个字、画在哪儿。
     *
     * 从那一行里离指针最近的字出发，两件事一起定：靠哪条边就画在哪条边，再按这个字往哪边写算它是字前还是
     * 字后。不拿浏览器给的位置倒推画法 —— 从右往左的字、折行处，一个位置有两个画法，倒推会画到行的另一头。
     */
    pointAt(x: number, y: number): { offset: number; at: CaretBox | null } {
      const last = root.lastElementChild;
      const end = { offset: source.length, at: null };
      if (!last || y > last.getBoundingClientRect().bottom) return end;
      const caret = caretFromPoint(x, y);
      if (!caret) return end;
      const index = runs.findIndex((run) => run.node === caret.node);
      if (index < 0) {
        // 点在不是原文的东西上（空列表项、脚注角标）：接在它前面那段字后面。
        const before = runs.findLast((run) => run.node.compareDocumentPosition(caret.node) & Node.DOCUMENT_POSITION_FOLLOWING);
        return { offset: before?.offsets.at(-1) ?? 0, at: null };
      }
      const row = rowAround(runs, index, caret.offset, y);
      // WebKit 给的字框往外取整，相邻两个叠上一个像素：落在里面的也比谁更深，深过一个像素就算一样。
      // 它量从右往左的一行里的数字，头一个的框还会罩住整个数：一样深取窄的那个。
      const apart = (box: DOMRect) => Math.max(box.left - x, x - box.right, -1);
      const hit = row.reduce<Glyph | null>((best, glyph) => {
        const closer = best ? apart(glyph.box) - apart(best.box) || glyph.box.width - best.box.width : -1;
        return closer < 0 ? glyph : best;
      }, null);
      if (!hit) return { offset: runs[index]!.offsets[caret.offset]!, at: null };
      const { node, offsets } = hit.run;
      // 表情、带附加符号的字由好几个码位拼成，不从中间断开。
      const { index: from, segment } = new Intl.Segmenter().segment(node.data).containing(hit.char)!;
      const to = from + segment.length;
      const box = rectOf(node, from, to);
      const onLeft = x < (box.left + box.right) / 2;
      return {
        offset: offsets[onLeft === isLeftward(node, from, to) ? to : from]!,
        at: { left: onLeft ? box.left : box.right, top: box.top, height: box.height },
      };
    },
    /** 光标停在原文这个位置时，画在屏幕上哪儿；一个字都没画出来时是 null。 */
    caretAt(offset: number): CaretBox | null {
      const glyph = glyphAt(offset);
      if (!glyph) return null;
      const { node, char, after } = glyph;
      const box = rectOf(node, char, char + 1);
      return { left: after === isLeftward(node, char, char + 1) ? box.right : box.left, top: box.top, height: box.height };
    },
    /** 光标停在原文这个位置时，对应渲染好的字里的哪一处。 */
    rangeAt(offset: number): Range | null {
      const glyph = glyphAt(offset);
      if (!glyph) return null;
      const range = document.createRange();
      range.setStart(glyph.node, glyph.after ? glyph.char : glyph.char + 1);
      return range;
    },
  };
}
