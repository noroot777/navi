// 渲染好的 Markdown 和它的原文之间，按字对应的那张表。给「点哪儿就从哪儿接着改」用：读的是渲染后的字，
// 改的是带记号的原文，两边差着 `#`、`**`、链接地址这些不画出来的东西，光有 DOM 位置换不出原文位置。
//
// 分两步：解析时把每个元素在原文里的起止写到 DOM 上（rehypeSourceRange），要用时再把两个边界之间的字和
// 那一小段原文逐字对上（readSourceMap）。边界是解析器给的，逐字只在一小段里找，所以记号、转义不会越对越偏；
// 有的渲染组件不把这两个属性带到 DOM 上（代码块、行内代码），那一处就并进前后两个边界之间，照样对得上。

type HastNode = {
  type: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
  position?: { start?: { offset?: number }; end?: { offset?: number } };
};

export const rehypeSourceRange = () => function stamp(node: HastNode): void {
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (node.type === "element" && start !== undefined && end !== undefined) {
    node.properties = { ...node.properties, dataSourceStart: start, dataSourceEnd: end };
  }
  node.children?.forEach(stamp);
};

/** 一段文字，和它每个字在原文里的位置。 */
type Run = { node: Text; offsets: number[] };

/** 界面自己加的字（复制按钮、图标）不在原文里。 */
const CHROME = "button, [aria-hidden='true']";

function readRuns(root: Element, source: string): Run[] {
  const tokens: (Text | number)[] = [];
  const walk = (node: Node) => {
    if (node instanceof Text) {
      tokens.push(node);
      return;
    }
    if (!(node instanceof HTMLElement) || node.matches(CHROME)) return;
    const { sourceStart, sourceEnd } = node.dataset;
    if (sourceStart) tokens.push(Number(sourceStart));
    node.childNodes.forEach(walk);
    if (sourceEnd) tokens.push(Number(sourceEnd));
  };
  walk(root);

  const runs: Run[] = [];
  let at = 0;
  // 从后往前先把每段字的上界（下一个边界）备好。脚注定义画在文末、原文却可以在前面，那时没有上界可用。
  const limits: number[] = [];
  for (let index = tokens.length - 1, next = source.length; index >= 0; index -= 1) {
    const token = tokens[index]!;
    if (typeof token === "number") next = token;
    limits[index] = next;
  }
  tokens.forEach((token, index) => {
    if (typeof token === "number") {
      at = token;
      return;
    }
    const limit = limits[index]! < at ? source.length : limits[index]!;
    const offsets = Array.from({ length: token.data.length }, (_, char) => {
      const found = source.slice(at, limit).indexOf(token.data[char]!);
      if (found < 0) return at;
      at += found + 1;
      return at - 1;
    });
    runs.push({ node: token, offsets });
  });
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
  const runs = readRuns(root, source);
  return {
    /** 屏幕上这一点落在原文的第几个字；点在正文下面的空白里就是文末。 */
    offsetAt(x: number, y: number): number {
      const last = root.lastElementChild;
      if (!last || y > last.getBoundingClientRect().bottom) return source.length;
      const caret = caretFromPoint(x, y);
      const run = runs.find((item) => item.node === caret?.node);
      if (caret && run?.offsets.length) {
        return run.offsets[caret.offset] ?? run.offsets.at(-1)! + 1;
      }
      const element = caret?.node instanceof Element ? caret.node : caret?.node.parentElement;
      return Number(element?.closest<HTMLElement>("[data-source-start]")?.dataset.sourceStart ?? source.length);
    },
    /** 原文这个位置画在屏幕上哪个高度（那一行的正中）；一个字都没画出来时是 null。 */
    centerOf(offset: number): number | null {
      const lineStart = source.lastIndexOf("\n", offset - 1) + 1;
      const nextBreak = source.indexOf("\n", offset);
      const lineEnd = nextBreak < 0 ? source.length : nextBreak;
      let best: { node: Text; char: number; cost: number } | null = null;
      for (const { node, offsets } of runs) {
        offsets.forEach((at, char) => {
          if (!node.data[char]!.trim()) return;
          // 先认同一行的字：光标停在行尾、行首记号前面时，隔着换行的邻居可能更近，却是另一行。
          const cost = Math.abs(at - offset) + (at >= lineStart && at <= lineEnd ? 0 : source.length);
          if (!best || cost < best.cost) best = { node, char, cost };
        });
      }
      if (!best) return null;
      const { node, char } = best as { node: Text; char: number };
      const range = document.createRange();
      range.setStart(node, char);
      range.setEnd(node, char + 1);
      const rect = range.getBoundingClientRect();
      return rect.top + rect.height / 2;
    },
  };
}
