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

/** 只记不连续的地方：`第几个字:原文位置`。 */
const encode = (offsets: number[]) => offsets
  .flatMap((at, index) => (index && at === offsets[index - 1]! + 1 ? [] : [`${index}:${at}`]))
  .join(" ");

/** 必须排在最后：写下去的是拆完之后每一段的位置。 */
export const remarkSourceMap = () => function write(node: MarkdownNode): void {
  node.children = node.children?.map((child, index) => {
    write(child);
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
    return {
      type: "sourceText",
      data: { hName: "span", hProperties: { dataSourceMap: encode(offsets) } },
      children: [{ ...child, value }],
    };
  });
};

/** 画出来的一段文字，和它每个字在原文里的位置。 */
type Run = { node: Text; offsets: number[] };

function readRuns(root: Element): Run[] {
  const runs: Run[] = [];
  for (const element of root.querySelectorAll<HTMLElement>("[data-source-map]")) {
    const pieces = element.dataset.sourceMap!.split(" ").map((piece) => piece.split(":").map(Number) as [number, number]);
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let index = 0; walker.nextNode();) {
      const node = walker.currentNode as Text;
      runs.push({
        node,
        offsets: Array.from({ length: node.length + 1 }, (_, char) => {
          const [from, at] = pieces.findLast((piece) => piece[0] <= index + char)!;
          return at + index + char - from;
        }),
      });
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
    /**
     * 光标停在原文这个位置时，画在屏幕上哪儿；一个字都没画出来时是 null。
     * 折行处同一个位置有两个画法（上一行行尾、下一行行首），`nearY` 说要靠近哪一行。
     */
    caretAt(offset: number, nearY?: number): { left: number; top: number; height: number } | null {
      const lineStart = source.lastIndexOf("\n", offset - 1) + 1;
      const nextBreak = source.indexOf("\n", offset);
      const lineEnd = nextBreak < 0 ? source.length : nextBreak;
      type Spot = { node: Text; char: number; cost: number };
      let before: Spot | null = null;
      let after: Spot | null = null;
      for (const { node, offsets } of runs) {
        for (let char = 0; char < node.length; char += 1) {
          if (node.data[char] === "\n") continue;
          const at = offsets[char]!;
          // 先认同一行的字：停在行尾、行首记号前面时，隔着换行的邻居可能更近，却是另一行。
          const cost = (at < offset ? offset - at - 1 : at - offset) + (at >= lineStart && at <= lineEnd ? 0 : source.length);
          if (at < offset) {
            if (!before || cost < before.cost) before = { node, char, cost };
            // 展开制表符补出来的空格和它后面那个字同一个位置，光标贴着字。
          } else if (!after || cost <= after.cost) after = { node, char, cost };
        }
      }
      const rectOf = (spot: Spot | null) => {
        if (!spot) return null;
        const range = document.createRange();
        range.setStart(spot.node, spot.char);
        range.setEnd(spot.node, spot.char + 1);
        return range.getBoundingClientRect();
      };
      const left = rectOf(before);
      const right = rectOf(after);
      const { cost: leftCost = Infinity } = (before ?? {}) as Partial<Spot>;
      const { cost: rightCost = Infinity } = (after ?? {}) as Partial<Spot>;
      const onLeft = leftCost < rightCost || (leftCost === rightCost && nearY !== undefined
        && !!left && !!right && nearY <= left.bottom && nearY < right.top);
      const rect = onLeft ? left : right;
      return rect && { left: onLeft ? rect.right : rect.left, top: rect.top, height: rect.height };
    },
  };
}
