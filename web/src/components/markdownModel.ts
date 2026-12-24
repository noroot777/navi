// 一份 Markdown 画出来有哪些东西、各自从原文哪儿来、套着哪些样式。改选中的内容（markdownEdit.ts）靠它定改哪儿，
// 改完再读一遍，核对没选中的是不是都还在。
//
// 「东西」不只是字：图片、脚注角标、分隔线、待办的勾、不画出来的链接定义都算。漏掉一种，它就会被当成
// 「这里没有没选中的」顺手删掉。

import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { remarkSourceOffsets } from "./markdownSourceMap.ts";
import { remarkTaskRefs } from "./markdownTaskRefs.tsx";
import type { MarkdownNode } from "./markdownText.ts";

/**
 * 看得见的一样东西，占原文的 [from, to)。
 * · text：一个字；object：图片、角标，能选中；
 * · between：换行、分隔线、待办的勾，屏幕上选不中它自己，两边都选中了它才算在里面；
 * · fixed：链接定义、没字的脚注，不画出来，选不到，永远留着。
 */
export type Atom = {
  kind: "text" | "object" | "between" | "fixed"; value: string; from: number; to: number; marks: string[]; leaf: Leaf;
  /** 在一个「字就是地址」的链接里：那个链接占的那一截。 */
  address?: [number, number];
};

/** 两头带记号的行内写法。`self`：字就是地址（`<https://…>`、任务引用），改了字就不再是它。 */
export type Mark = {
  kind: "mark"; type: string; key: string; self: boolean;
  from: number; to: number; open: string; close: string; children: Inline[];
  /** 改了里面的字以后该用的收尾，跟原来的不一样才有。 */
  renamed?: string;
};
export type Inline = Atom | Mark;

/** 圈出一块地方的写法：代码块、表格、脚注定义，里外的字不能并到一起。 */
export type Frame = { type: string; from: number; to: number; id?: string };

/** 直接装着字的一块：段落、标题、格子、代码块……`from`、`to` 是里面的字占的那一截，`outer` 是整块。 */
export type Leaf = {
  type: string; from: number; to: number; outer: [number, number];
  /** 外面套着的各层，连它自己；`parents` 是各层从哪儿开始。 */
  path: string; parents: number[]; frames: Frame[]; content: Inline[]; atoms: Atom[];
};

type Node = Omit<MarkdownNode, "children"> & {
  depth?: number; checked?: boolean | null; identifier?: string; label?: string; referenceType?: string; children?: Node[];
};

const LEAVES = new Set(["paragraph", "heading", "tableCell", "code", "html", "definition", "thematicBreak"]);
const FRAMES = new Set(["code", "table", "tableCell", "footnoteDefinition"]);

const startOf = (node: Node): number => node.position?.start.offset ?? node.data?.offsets?.[0] ?? startOf(node.children![0]!);
const endOf = (node: Node): number => node.position?.end.offset ?? node.data?.offsets?.at(-1) ?? endOf(node.children!.at(-1)!);

export function readMarkdown(source: string): { leaves: Leaf[]; atoms: Atom[] } {
  const tree = fromMarkdown(source, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }) as Node;
  remarkSourceOffsets()(tree as MarkdownNode, { toString: () => source });
  remarkTaskRefs()(tree as MarkdownNode);
  const leaves: Leaf[] = [];

  const readLeaf = (node: Node, type: string, range: [number, number], path: string, parents: number[], frames: Frame[]) => {
    const leaf: Leaf = { type, from: range[0], to: range[1], outer: range, path, parents, frames, content: [], atoms: [] };
    leaves.push(leaf);
    const atom = (kind: Atom["kind"], value: string, from: number, to: number, marks: string[], address?: [number, number]): Atom => {
      const made = { kind, value, from, to, marks, leaf, address };
      leaf.atoms.push(made);
      return made;
    };
    const chars = (from: Node, marks: string[], address?: [number, number]): Atom[] => {
      const { value = "", data } = from;
      const offsets = data?.offsets;
      // 对不上原文的字动不了，整段当一样东西留着。
      if (!offsets) return value ? [atom("fixed", value, startOf(from), endOf(from), marks, address)] : [];
      const made: Atom[] = [];
      let pending = "";
      for (let index = 0; index < value.length; index += 1) {
        pending += value[index]!;
        let start = offsets[index]!;
        let end = offsets[index + 1]!;
        // 一个实体能读出两个码位：合起来算一个字。
        if (end === start) continue;
        // 表格里的行内代码：竖线前面的反斜杠跟着竖线，不跟着前一个字。
        if (value[index] === "|" && source[start - 1] === "\\" && made.length) made.at(-1)!.to = start -= 1;
        if (source[end - 1] === "\\" && value[index + 1] === "|" && end - start > 1) end -= 1;
        const kind = pending === "\n" && type !== "code" && type !== "html" ? "between" : "text";
        made.push(atom(kind, pending, start, end, marks, address));
        pending = "";
      }
      return made;
    };
    const inline = (parent: Node, marks: string[], address?: [number, number]): Inline[] => parent.children!.flatMap((child, index): Inline[] => {
      if (child.type === "text" || child.type === "html") return chars(child, marks, address);
      const from = child.data?.range?.[0] ?? startOf(child);
      const to = child.data?.range?.[1] ?? endOf(child);
      // 硬换行带着下一行开头的引用号、缩进。
      if (child.type === "break") return [atom("between", "\n", from, parent.children![index + 1] ? startOf(parent.children![index + 1]!) : to, marks)];
      if (["image", "imageReference", "footnoteReference"].includes(child.type)) {
        return [atom("object", `${child.type}:${child.url ?? child.identifier}`, from, to, marks)];
      }
      const code = child.type === "inlineCode";
      const isLink = child.type === "link" || child.type === "linkReference";
      const self = child.type === "link" && source[from] !== "[" || !!child.data?.range;
      const key = isLink ? `link:${child.url ?? `#${child.identifier}`}` : child.type;
      const inside = [...marks, key].sort();
      const own: [number, number] | undefined = self ? [from, to] : address;
      const children = code ? chars(child, inside) : inline(child, inside, own);
      // 光写着的网址：没有记号，就是字。
      if (self && source[from] !== "<" && !child.data?.range) return children;
      if (!children.length) return [atom("object", key, from, to, marks)];
      const inner = code ? [startOf({ ...child, position: undefined }), endOf({ ...child, position: undefined })] : [startOf(child.children![0]!), endOf(child.children!.at(-1)!)];
      // 只写了名字的引用链接，名字一改就对不上定义：改的时候把定义的名字另写出来。
      const renamed = child.type === "linkReference" && child.referenceType !== "full" ? `][${child.label}]` : undefined;
      return [{ kind: "mark", type: child.type, key, self, from, to, open: source.slice(from, inner[0]), close: source.slice(inner[1], to), children, renamed }];
    });
    if (node.children) leaf.content = node.children.length ? inline(node, []) : [];
    else if (type === "code" || type === "html") leaf.content = chars(node, []);
    else leaf.content = [atom(type === "thematicBreak" || type === "checkbox" ? "between" : "fixed", `${type}:${node.identifier ?? ""}`, ...range, [])];
    if (leaf.content.length && type !== "checkbox") [leaf.from, leaf.to] = [leaf.content[0]!.from, leaf.content.at(-1)!.to];
  };

  const walk = (node: Node, path: string, above: number[], frames: Frame[]) => {
    const own = `${path}/${node.type}${node.depth ?? ""}`;
    const range: [number, number] = [startOf(node), endOf(node)];
    const parents = [...above, range[0]];
    if (FRAMES.has(node.type)) frames = [...frames, { type: node.type, from: range[0], to: range[1], id: node.identifier }];
    if (node.type === "footnoteDefinition") readLeaf({ type: node.type, identifier: node.identifier }, "note", [range[0], range[0]], own, parents, frames);
    if (typeof node.checked === "boolean") {
      const box = source.indexOf("[", range[0]);
      readLeaf({ type: "checkbox" }, "checkbox", [box, box + 3], own, parents, frames);
    }
    if (LEAVES.has(node.type)) readLeaf(node, node.type, range, own, parents, frames);
    else node.children?.forEach((child) => walk(child, own, parents, frames));
  };
  tree.children!.forEach((child) => walk(child as Node, "", [], []));
  return { leaves, atoms: leaves.flatMap((leaf) => leaf.atoms) };
}
