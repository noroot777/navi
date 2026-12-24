// 在渲染好的正文上选中一段，打字、删除、粘贴时原文该怎么改。
//
// 屏幕上连着的一段，在原文里不一定连着；删掉几个字，剩下的记号也不一定还认得出来。哪种写法挨着哪种写法会坏，
// 列不完，所以不靠列举担保，而是**改完重新解析一遍对账**（keepsRest）：没选中的每一样东西都还在，套着的样式没变，
// 没有多出来一个记号被画成字。对不上就换一种改法；都不行就不改，由调用方亮出原文让人自己来。
//
// 怎么改是在语法树上算的（makeRun）：选中的拿掉，新写的字放在选区开头，剩下的照原文抄回去，样式的记号重新套上。

import { readMarkdown, type Atom, type Frame, type Inline, type Leaf, type Mark } from "./markdownModel.ts";
import type { SourceSelection } from "./markdownSourceMap.ts";

/** 把 [from, to) 换成 `insert`，光标停在 `caret`。 */
export type SourceEdit = { from: number; to: number; insert: string; caret: number };

type Typed = { kind: "typed"; text: string };
type Item = Atom | Typed | { kind: "gap" } | (Omit<Mark, "children"> & { children: Item[]; touched: boolean });
type MarkItem = Extract<Item, { kind: "mark" }>;
/** 写回去的一截：`at` 是它在原来的原文里的位置，新写的字和重新套上的记号没有。 */
type Piece = { text: string; at: number | null; typed?: boolean };

/** 一处改动：几块并成一块，[from, to) 换成 `items`；`whole` 是连块的外壳一起换掉了。 */
type Run = { from: number; to: number; leaf: Leaf; items: Item[]; whole: boolean };

/** 同一处改动的几种写法，前面的对不上才用后面的。 */
type Style = {
  /** 新写的字不跟着套样式。 */
  bare?: boolean;
  /** 一块开头剩下的空白不要了：画不出来，留着却会改了列表的缩进。 */
  trim?: boolean;
  /** 里侧是标点、图片、代码的样式紧贴着外面的字就不认：外面空一格。 */
  spaced?: boolean;
  /** 整块都空了就连块一起拿掉（列表项、引用）。 */
  drop?: boolean;
  /** 新写的字里的记号都当普通字。 */
  literal?: boolean;
};

const PUNCTUATION = /[!-/:-@[-`{-~]/;
/** 靠两边挨着什么字才算数的记号：里侧不能是空白。 */
const FLANKED = new Set(["strong", "emphasis", "delete"]);
const isMark = (item: Item | undefined): item is MarkItem => item?.kind === "mark";

export function replaceSelection(source: string, selection: SourceSelection, text: string): SourceEdit | null {
  const { leaves, atoms } = readMarkdown(source);
  const picked = pickedAtoms(source, atoms, selection);
  const under = (at: number) => atoms.find((atom) => picked.has(atom) && atom.from <= at && atom.to > at);
  const home = under(selection.first[0]) ?? selection.spans.map(([from]) => under(from)).find(Boolean);
  if (!home) return null;
  const kept = atoms.filter((atom) => !picked.has(atom));
  // 只有这一个出口，交出去的就是对过账的那一份。
  const attempt = (style: Style) => {
    const runs = collectRuns(source, leaves, picked, home, text, style);
    // 删掉前面的字，后面的标点可能变成了记号（`a - b` 删掉 a）：哪个变了就给哪个加反斜杠。
    const escaped = new Set<number>();
    for (let round = 0; round < 6; round += 1) {
      const result = write(source, runs, home, escaped);
      const lost = keepsRest(result, kept, [...picked], runs);
      if (lost === true) return result.edit;
      const next = lost && kept.slice(kept.indexOf(lost), kept.indexOf(lost) + 12)
        .find((atom) => atom.leaf === lost.leaf && PUNCTUATION.test(source[atom.from]!) && atom.value === source[atom.from] && !escaped.has(atom.from));
      if (!next) return null;
      escaped.add(next.from);
    }
    return null;
  };
  const styles: Style[] = [
    {}, { drop: true }, { trim: true }, { trim: true, spaced: true }, ...(text ? [{ trim: true, bare: true }, { trim: true, literal: true }, { trim: true, literal: true, spaced: true }] : []),
  ];
  for (const style of styles) {
    const edit = attempt(style);
    if (edit) return edit;
  }
  return null;
}

function pickedAtoms(source: string, atoms: Atom[], { spans }: SourceSelection): Set<Atom> {
  const covered = new Uint8Array(source.length + 1);
  for (const [from, to] of spans) covered.fill(1, from, to);
  const picked = new Set<Atom>();
  let within = false;
  let between: Atom[] = [];
  for (const atom of atoms) {
    if (atom.kind === "between") {
      between.push(atom);
      continue;
    }
    const inside = atom.kind !== "fixed" && covered.subarray(atom.from, atom.to).includes(1);
    if (inside) picked.add(atom);
    // 自己选不中的，两边都选中了就在里面；中间隔着链接定义也算。
    if (atom.kind === "fixed") continue;
    if (inside && within) for (const each of between) picked.add(each);
    within = inside;
    between = [];
  }
  return picked;
}

function collectRuns(source: string, leaves: Leaf[], picked: Set<Atom>, home: Atom, text: string, style: Style): Run[] {
  const keyOf = ({ type, from }: Frame) => `${type}:${from}`;
  // 里面还有东西留着的；正文里还引着的脚注也算，定义留个空的，不然引用变成一串方括号。
  const staying = new Set<string>();
  const cited = new Set(leaves.flatMap((leaf) => leaf.atoms).filter((atom) => !picked.has(atom)).map((atom) => atom.value));
  for (const leaf of leaves) {
    const stays = leaf.type !== "note" && leaf.atoms.some((atom) => !picked.has(atom));
    for (const frame of leaf.frames) if (stays || cited.has(`footnoteReference:${frame.id}`)) staying.add(keyOf(frame));
  }
  // 格子空了还是格子，只跟着整张表走。
  const removed = (frame: Frame) => frame.type !== "tableCell" && !staying.has(keyOf(frame));

  const runs: Run[] = [];
  let open: { zone: string; leaves: Leaf[] } | null = null;
  const close = () => {
    if (open) runs.push(makeRun(source, open.leaves, picked, home, text, style, removed));
    open = null;
  };
  for (const leaf of leaves) {
    const solid = leaf.atoms.filter((atom) => atom.kind !== "fixed");
    if (!leaf.atoms.length || leaf.type === "note") continue;
    // 代码块、格子、留着的脚注各是一块，里外不并；整个选中的就跟外面的连着。
    const table = leaf.frames.find(({ type }) => type === "table");
    const zone = leaf.frames.filter((frame) => !removed(frame) && !(frame.type === "tableCell" && removed(table!))).map(keyOf).join("/");
    if (!solid.length || !picked.has(solid[0]!) || (open && open.zone !== zone)) close();
    if (!solid.some((atom) => picked.has(atom))) continue;
    open ??= { zone, leaves: [] };
    open.leaves.push(leaf);
    if (!picked.has(solid.at(-1)!)) close();
  }
  close();
  return runs;
}

function makeRun(source: string, leaves: Leaf[], picked: Set<Atom>, home: Atom, text: string, style: Style, removed: (frame: Frame) => boolean): Run {
  const [first, last] = [leaves[0]!, leaves.at(-1)!];
  const inCell = first.type === "tableCell" && !first.frames.some(removed);
  // 格子里不能换行，竖线是格子的边。
  let written = inCell ? text.replace(/\n+/g, " ").replace(/\|/g, "\\|") : text;
  // 另起的行还在这一块里：前面带上它的引用号，列表、脚注的记号换成一样宽的缩进。
  const lead = source.slice(source.lastIndexOf("\n", first.from - 1) + 1, first.from)
    .replace(/\[\^[^\]]*\]:\s*$/, "    ").replace(/(\[[ xX]\]\s+|#+\s+)$/, "").replace(/[^\s>]/g, " ");
  if (!inCell) written = written.replace(/\n/g, `\n${lead}`).replace(/[ \t]+(?=\n)/g, "");
  if (style.literal) written = written.replace(/\\?[!-/:-@[-`{-~]/g, (char) => (char.length > 1 ? char : `\\${char}`));

  const prune = (items: Inline[]): Item[] => items.flatMap((item): Item[] => {
    if (item.kind !== "mark") return !picked.has(item) ? [item] : item === home && text ? [{ kind: "typed", text: written }] : [];
    const children = prune(item.children);
    const touched = children.length !== item.children.length || children.some((child, index) => child !== item.children[index] && (!isMark(child) || child.touched));
    // 字就是地址的，改了字就只剩字。
    if (item.self && touched) return children;
    return children.length ? [{ ...item, children, touched }] : [];
  });
  const items = tidy(leaves.flatMap((leaf) => prune(leaf.content)), style);
  if (style.trim && first.type !== "code" && first.type !== "html") while (items[0] && isBlank(items[0])) items.shift();

  const bound = (leaf: Leaf) => {
    const frame = leaf.frames.find(removed);
    // 只选了代码块里的字、换成别的，还是代码块。
    const whole = frame && !(leaves.length === 1 && leaf.type === "code" && text) ? [frame.from, frame.to] as const : null;
    // `标题\n===` 的字没了，底下那道线会变成别的东西。
    const bare = leaves.length === 1 && !items.length && leaf.type === "heading" && leaf.outer[0] === leaf.from ? leaf.outer : null;
    return whole ?? bare ?? [leaf.from, leaf.to] as const;
  };
  let [from, to] = [bound(first)[0], bound(last)[1]];
  if (style.drop && !items.length && first.frames.every(removed)) {
    from = source.lastIndexOf("\n", from - 1) + 1;
    to = source.indexOf("\n", to) + 1 || source.length;
  }
  return { from, to, leaf: first, items, whole: from !== first.from };
}

/** 新套上去的记号要成对：贴在一起的同一种样式并成一段，里侧的空白让到外面，分成几段的字不套样式。 */
function tidy(items: Item[], style: Style): Item[] {
  const joined: Item[] = [];
  for (const item of items) {
    const last = joined.at(-1);
    // 中间拿掉了东西才贴到一起的；原来就挨着的不动。
    if (isMark(item) && isMark(last) && last.key === item.key && (FLANKED.has(item.type) || item.type === "inlineCode") && last.to !== item.from) {
      joined[joined.length - 1] = { ...last, to: item.to, close: last.type === "inlineCode" ? item.close : last.open, children: [...last.children, ...item.children], touched: true };
    } else joined.push(item);
  }
  return joined.flatMap((item, index): Item[] => {
    const last = joined[index - 1];
    // 网址后面贴上字，就都算成网址了；前面贴上字，就不认了。
    if (style.spaced && last && (addressOf(last) || addressOf(item)) && !("to" in last && "from" in item && last.to === item.from)
      && !isBlank(last) && !isBlank(item)) return [{ kind: "gap" }, item];
    if (!isMark(item)) return [item];
    const children = tidy(item.children, style);
    const wrap = (part: Item[]): Item[] => (part.length ? [{ ...item, children: part, touched: true }] : []);
    const outside = children.findIndex((child) => child.kind === "typed" && (style.bare || /\n[ \t]*\n/.test(child.text)));
    if (outside >= 0) {
      return tidy([...wrap(children.slice(0, outside)), children[outside]!, ...wrap(children.slice(outside + 1))], { ...style, bare: false });
    }
    if (!FLANKED.has(item.type)) return [{ ...item, children }];
    const [before, inner, after] = item.touched ? trimEdges(children) : [[], children, []];
    if (!inner.length) return [...before, ...after];
    const gap = (beside: Item[], edge: string, outer: string): Item[] => (
      style.spaced && !beside.length && isWord(outer) && (item.open.startsWith("_") || !isWord(edge)) ? [{ kind: "gap" }] : []
    );
    return [
      ...before, ...gap(before, textOf(inner[0]).slice(0, 1), textOf(joined[index - 1]).slice(-1)),
      { ...item, children: inner },
      ...gap(after, textOf(inner.at(-1)).slice(-1), textOf(joined[index + 1]).slice(0, 1)), ...after,
    ];
  });
}

const addressOf = (item: Item) => (item.kind === "text" ? item.address : isMark(item) && item.self);
const textOf = (item: Item | undefined) => (item?.kind === "typed" ? item.text : item?.kind === "text" ? item.value : "");
/** 紧贴着样式记号的是不是一个字：空白、标点、别的记号都不是。 */
const isWord = (char: string) => /[^\s\p{P}\p{S}]/u.test(char);

/** 两头的空白让到外面。 */
function trimEdges(items: Item[]): [Item[], Item[], Item[]] {
  const flat = items.flatMap((item): Item[] => (item.kind === "typed" ? item.text.split(/(^\s+|\s+$)/).filter(Boolean).map((text) => ({ kind: "typed", text })) : [item]));
  const isLoose = (item: Item) => (item.kind === "typed" ? !item.text.trim() : isBlank(item));
  let from = 0;
  let to = flat.length;
  while (from < to && isLoose(flat[from]!)) from += 1;
  while (to > from && isLoose(flat[to - 1]!)) to -= 1;
  return [flat.slice(0, from), flat.slice(from, to), flat.slice(to)];
}

type Written = { edit: SourceEdit; result: string; origin: (at: number) => number | null | "typed" };

function write(source: string, runs: Run[], home: Atom, escaped: Set<number>): Written {
  const pieces: Piece[] = [];
  const emit = (items: Item[]) => {
    for (const item of items) {
      if (item.kind === "typed") pieces.push({ text: item.text, at: null, typed: true });
      else if (item.kind === "gap") pieces.push({ text: " ", at: null });
      else if (item.kind !== "mark") pieces.push({ text: (escaped.has(item.from) ? "\\" : "") + source.slice(item.from, item.to), at: item.from });
      else if (item.touched && item.type === "inlineCode") {
        const [fence, pad] = fenceFor(item.children.map((child) => ("from" in child ? source.slice(child.from, child.to) : "text" in child ? child.text : "")).join(""));
        pieces.push({ text: fence + pad, at: null });
        emit(item.children);
        pieces.push({ text: pad + fence, at: null });
      } else {
        pieces.push({ text: item.open, at: null });
        emit(item.children);
        pieces.push({ text: (item.touched && item.renamed) || item.close, at: null });
      }
    }
  };
  let last = runs[0]!.from;
  let caretPiece = -1;
  for (const run of runs) {
    pieces.push({ text: source.slice(last, run.from), at: last });
    const begin = pieces.length;
    emit(run.items);
    if (home.from >= run.from && home.from < run.to) {
      caretPiece = begin - 1;
      const typed = pieces.findLastIndex((piece) => piece.typed);
      for (let index = begin; index < pieces.length; index += 1) if (pieces[index]!.at !== null && pieces[index]!.at! < home.from) caretPiece = index;
      if (typed >= 0) caretPiece = typed;
    }
    last = run.to;
  }
  const from = runs[0]!.from;
  const insert = pieces.map((piece) => piece.text).join("");
  const caret = from + pieces.slice(0, caretPiece + 1).reduce((length, piece) => length + piece.text.length, 0);
  const starts: number[] = [];
  pieces.reduce((at, piece) => (starts.push(at), at + piece.text.length), from);
  const origin = (at: number) => {
    if (at < from) return at;
    if (at >= from + insert.length) return at - insert.length - from + last;
    let low = 0;
    for (let high = pieces.length; high - low > 1;) {
      const middle = (low + high) >> 1;
      if (starts[middle]! <= at) low = middle;
      else high = middle;
    }
    const piece = pieces[low]!;
    return piece.typed ? "typed" : piece.at === null ? null : piece.at + at - starts[low]!;
  };
  return { edit: { from, to: last, insert, caret }, result: source.slice(0, from) + insert + source.slice(last), origin };
}

/** 行内代码两头的反引号要比里面的都长；里面顶头就是反引号、或两头都是空格的，隔一个空格。 */
function fenceFor(content: string): [string, string] {
  const runs = new Set((content.match(/`+/g) ?? []).map((run) => run.length));
  let length = 1;
  while (runs.has(length)) length += 1;
  return ["`".repeat(length), /^`|`$|^ .*[^ ].* $/s.test(content) ? " " : ""];
}

const isBlank = (atom: Item) => "value" in atom && atom.kind !== "object" && atom.kind !== "fixed" && !atom.value.trim();
const isolated = (leaf: Leaf) => leaf.frames.map(({ type }) => type).join("/");

/** 重新解析，没选中的是不是一样不少、样式照旧；不是就给出头一个对不上的，多出来了东西给 null。 */
function keepsRest({ result, origin }: Written, kept: Atom[], picked: Atom[], runs: Run[]): true | Atom | null {
  const boxes = kept.filter((atom) => atom.leaf.type === "checkbox");
  // 待办的字删光了，`[ ]` 就画成了字：Markdown 里空的待办只能这么写。
  const inBox = (at: number) => boxes.some((box) => at >= box.from && at < box.to);
  // 整个拿掉的脚注，定义也不留。
  const isDropped = ({ leaf, from }: Atom) => leaf.type === "note" && runs.some((run) => from >= run.from && from < run.to);
  const left = kept.filter((atom) => !isBlank(atom) && atom.leaf.type !== "checkbox" && !isDropped(atom));
  const runOf = (leaf: Leaf) => runs.find((run) => run.leaf === leaf || (leaf.from >= run.from && leaf.to <= run.to));
  // 上一级（列表项）选进去删掉了的，自己往外挪一级。
  const lostParent = (leaf: Leaf) => leaf.parents.some((from) => runs.some((run) => from > run.from && from < run.to));
  const cut = ([from, to]: [number, number]) => picked.some((atom) => atom.from >= from && atom.to <= to);
  let index = 0;
  for (const atom of readMarkdown(result).atoms) {
    if (isBlank(atom) || atom.leaf.type === "checkbox") continue;
    const at = origin(atom.from);
    if (at === "typed" || (at !== null && inBox(at))) continue;
    const expected = left[index];
    if (at === null || !expected) return expected ?? null;
    if (at !== expected.from || atom.value !== expected.value) return expected;
    // 网址自己被改了一截，它就不再是原来那个网址；没碰它的还得是。
    const { address } = expected;
    const edited = address && runs.some((run) => run.from < address[1] && run.to > address[0]) && cut(address);
    const marks = (of: Atom) => (edited ? of.marks.filter((mark) => !mark.startsWith("link:")) : of.marks).join();
    if (marks(atom) !== marks(expected) || isolated(atom.leaf) !== isolated(expected.leaf)) return expected;
    // 接到前一块后面的跟着前一块；前一块整个没了的，自己是什么还是什么。
    const run = runOf(expected.leaf);
    const path = run && !run.whole ? run.leaf.path : expected.leaf.path;
    if (!run?.whole && !lostParent(expected.leaf) && atom.leaf.path !== path) return expected;
    index += 1;
  }
  return index === left.length || left[index]!;
}
