// 渲染好的 Markdown 和它的原文之间，按字对应的那张表。给「点哪儿就从哪儿接着改」用：读的是渲染后的字，
// 改的是带记号的原文，两边差着 `#`、`**`、转义、实体这些，光有 DOM 位置换不出原文位置。
//
// 表在解析时就做好、随文字带到 DOM 上（remarkSourceMap 写 `data-source-map`），用的时候只读（readSourceMap）。
// 不在用的时候拿渲染后的字回原文里找：同一个字在围栏的语言名、反引号、`&amp;` 里都可能出现，找到了也不能
// 说明就是它；是哪一处只有解析那一刻知道。

import { TASK_REF } from "./markdownTaskRefs.tsx";

type MarkdownNode = {
  type: string;
  value?: string;
  children?: MarkdownNode[];
  data?: { hName?: string; hProperties?: Record<string, unknown> };
  position?: { start?: { offset?: number }; end?: { offset?: number } };
};

/** 每个字在原文里的位置，末尾多一项：最后一个字之后。 */
type Offsets = number[];

const REFERENCE = /^&(?:#\d{1,7}|#x[\da-f]{1,6}|[a-z\d]{1,31});/i;
const ESCAPE = /^\\[!-/:-@[-`{-~]/;

/** 一个字符引用解出来几个字；不认识的名字按原文显示，回 0。 */
function referenceLength(reference: string): number {
  const decoder = document.createElement("textarea");
  decoder.innerHTML = reference;
  const decoded = decoder.value;
  return decoded.endsWith(";") && !/^&(?:semi|#0*59|#x0*3b);$/i.test(reference) ? 0 : decoded.length;
}

/** 折行处原文比值多出来的：上一行行尾的空白，下一行的缩进和引用记号。 */
function skipLinePrefix(raw: string, at: number, next: string | undefined): number {
  let index = at;
  while (index < raw.length && raw[index] !== next && " \t>".includes(raw[index]!)) index += 1;
  return index;
}

/** 行内文字：值是原文去掉转义、解开实体、收掉折行缩进之后的样子，照同样的规则走一遍。 */
function inlineOffsets(raw: string, value: string, start: number, decode: boolean): Offsets {
  const literal = !decode || raw === value;
  const offsets: Offsets = [];
  let at = 0;
  while (offsets.length < value.length && at < raw.length) {
    const char = value[offsets.length]!;
    if (!literal && ESCAPE.test(raw.slice(at, at + 2))) {
      offsets.push(start + at);
      at += 2;
      continue;
    }
    const reference = literal ? undefined : REFERENCE.exec(raw.slice(at, at + 40))?.[0];
    const decoded = reference ? referenceLength(reference) : 0;
    if (reference && decoded) {
      for (let index = 0; index < decoded; index += 1) offsets.push(start + at);
      at += reference.length;
      continue;
    }
    // 行内代码里的换行在值里是空格。
    if (raw[at] === "\n") {
      offsets.push(start + at);
      at = skipLinePrefix(raw, at + 1, value[offsets.length]);
      continue;
    }
    if (raw[at] === char) offsets.push(start + at);
    at += 1;
  }
  while (offsets.length <= value.length) offsets.push(start + at);
  return offsets;
}

/** 整块的字（代码块、HTML）：每行的值就是原文那行去掉缩进和引用记号，从行尾对齐。 */
function blockOffsets(raw: string, value: string, start: number, skipLines: number): Offsets {
  const rawLines = raw.split("\n");
  const offsets: Offsets = [];
  let lineStart = start;
  rawLines.slice(0, skipLines).forEach((line) => { lineStart += line.length + 1; });
  value.split("\n").forEach((line, index) => {
    const rawLine = rawLines[index + skipLines] ?? "";
    const from = lineStart + Math.max(0, rawLine.length - line.length);
    // 多推一项：这一行的换行符，最后一行则是末尾那一项。
    for (let char = 0; char <= line.length; char += 1) offsets.push(from + char);
    lineStart += rawLine.length + 1;
  });
  return offsets;
}

function offsetsOf(node: MarkdownNode, source: string): Offsets | null {
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  const { value } = node;
  if (start === undefined || end === undefined || value === undefined) return null;
  const raw = source.slice(start, end);
  if (node.type === "code") return blockOffsets(raw, value, start, /^(?:`{3}|~{3})/.test(raw) ? 1 : 0);
  if (node.type === "html") return blockOffsets(raw, value, start, 0);
  if (node.type === "text") return inlineOffsets(raw, value, start, true);
  // 行内代码：去掉两头的反引号；两头各有一个空格时那一对也不算内容。
  const fence = /^`+/.exec(raw)![0].length;
  const inner = raw.slice(fence, raw.length - fence);
  const padded = /^[ \n]/.test(inner) && /[ \n]$/.test(inner) && inner.trim() !== "";
  const pad = padded ? 1 : 0;
  return inlineOffsets(inner.slice(pad, inner.length - pad), value, start + fence + pad, false);
}

/** 只记不连续的地方：`第几个字:原文位置`。 */
const encode = (offsets: Offsets) => offsets
  .flatMap((at, index) => (index && at === offsets[index - 1]! + 1 ? [] : [`${index}:${at}`]))
  .join(" ");

const wrap = (node: MarkdownNode, offsets: Offsets): MarkdownNode => ({
  type: "sourceText",
  data: { hName: "span", hProperties: { dataSourceMap: encode(offsets) } },
  children: [node],
});

/** 任务引用画出来只有任务号，单独成一段，前后的字才各对各的。 */
function wrapText(node: MarkdownNode, offsets: Offsets): MarkdownNode[] {
  const value = node.value!;
  const pieces: MarkdownNode[] = [];
  const add = (from: number, to: number, hidden = 0) => {
    if (to > from) pieces.push(wrap({ type: "text", value: value.slice(from, to) }, offsets.slice(from + hidden, to + 1)));
  };
  let last = 0;
  for (const match of value.matchAll(TASK_REF)) {
    add(last, match.index);
    last = match.index + match[0].length;
    add(match.index, last, match[0].indexOf(match[1]!));
  }
  add(last, value.length);
  return pieces;
}

/** 必须排在会拆文字的插件（软换行、任务引用）前面：拆过之后的字就没有原文位置了。 */
export const remarkSourceMap = () => (tree: MarkdownNode, file: { toString(): string }): void => {
  const source = String(file);
  const visit = (node: MarkdownNode): void => {
    node.children = node.children?.flatMap((child) => {
      const offsets = offsetsOf(child, source);
      if (!offsets) {
        visit(child);
        return [child];
      }
      if (child.type === "text") return wrapText(child, offsets);
      if (child.type === "html") return [wrap(child, offsets)];
      child.data = { ...child.data, hProperties: { ...child.data?.hProperties, dataSourceMap: encode(offsets) } };
      return [child];
    });
  };
  visit(tree);
};

/** 一段文字和它每个字在原文里的位置。 */
type Run = { node: Text; offsets: Offsets };

function readRuns(root: Element): Run[] {
  const runs: Run[] = [];
  for (const element of root.querySelectorAll<HTMLElement>("[data-source-map]")) {
    const pieces = element.dataset.sourceMap!.split(" ").map((piece) => piece.split(":").map(Number) as [number, number]);
    const offsetOf = (index: number) => {
      const [from, at] = pieces.findLast((piece) => piece[0] <= index)!;
      return at + index - from;
    };
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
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

function rectOf(node: Text, char: number): DOMRect {
  const range = document.createRange();
  range.setStart(node, char);
  range.setEnd(node, char + 1);
  return range.getBoundingClientRect();
}

export function readSourceMap(root: Element, source: string) {
  const runs = readRuns(root);
  return {
    /** 屏幕上这一点落在原文的第几个字；点在正文下面的空白里就是文末。 */
    offsetAt(x: number, y: number): number {
      const last = root.lastElementChild;
      if (!last || y > last.getBoundingClientRect().bottom) return source.length;
      const caret = caretFromPoint(x, y);
      if (!caret) return source.length;
      const run = runs.find((item) => item.node === caret.node);
      if (run) return run.offsets[caret.offset]!;
      // 点在不是原文的东西上（空列表项、脚注角标）：接在它前面那段字后面。
      const before = runs.findLast((item) => item.node.compareDocumentPosition(caret.node) & Node.DOCUMENT_POSITION_FOLLOWING);
      return before?.offsets.at(-1) ?? 0;
    },
    /** 屏幕上这一点压着的那个词，在原文里的起止；没压着字时是 null。 */
    wordAt(x: number, y: number): [number, number] | null {
      const caret = caretFromPoint(x, y);
      const run = runs.find((item) => item.node === caret?.node);
      if (!caret || !run) return null;
      // 光标落在离得近的那条字缝上，压着的字可能在缝的左边。
      const char = [caret.offset - 1, caret.offset].find((index) => {
        if (index < 0 || index >= run.node.length) return false;
        const rect = rectOf(run.node, index);
        return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
      });
      if (char === undefined) return null;
      const word = new Intl.Segmenter(undefined, { granularity: "word" }).segment(run.node.data).containing(char)!;
      return [run.offsets[word.index]!, run.offsets[word.index + word.segment.length]!];
    },
    /** 原文这个位置画在屏幕上哪个高度（那一行的正中）；一个字都没画出来时是 null。 */
    centerOf(offset: number): number | null {
      const lineStart = source.lastIndexOf("\n", offset - 1) + 1;
      const nextBreak = source.indexOf("\n", offset);
      const lineEnd = nextBreak < 0 ? source.length : nextBreak;
      let best: { node: Text; char: number; cost: number } | null = null;
      for (const { node, offsets } of runs) {
        for (let char = 0; char < node.length; char += 1) {
          if (!node.data[char]!.trim()) continue;
          const at = offsets[char]!;
          // 先认同一行的字：光标停在行尾、行首记号前面时，隔着换行的邻居可能更近，却是另一行。
          const cost = Math.abs(at - offset) + (at >= lineStart && at <= lineEnd ? 0 : source.length);
          if (!best || cost < best.cost) best = { node, char, cost };
        }
      }
      if (!best) return null;
      const rect = rectOf(best.node, best.char);
      return rect.top + rect.height / 2;
    },
  };
}
