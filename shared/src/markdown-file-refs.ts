// 一段回复里「给出来的文件」：图片、链接、行内代码里的路径。只管认写法、把目的地原样
// 交出来，指的是哪个文件、在不在，由服务端答（server/src/reply-files.ts）。
//
// 语法一律问渲染器那颗解析树（markdown-images.ts 顶部说了为什么不用正则）。
import { offsets, parse, walk } from "./markdown-images.ts";

export type MarkdownFileRef = {
  kind: "image" | "link" | "code";
  /** 目的地原文（链接、图片）或反引号里的那一串。 */
  target: string;
  /**
   * 行内代码才有：它是单独摆出来的（自成一行、一个列表项、一格表格，或跟在「成片：」这样的标签后面，
   * 而且后面没有接着说下去），不是一句话里提到的。
   */
  apart?: boolean;
};

const LIST_MARK = /^[\s>]*(?:[-*+]|\d+[.)])?\s*(?:\[[ xX]\]\s*)?/;
/** 紧挨在前面、同样是路径的那几个：`a.mp4`、`b.mp4`。 */
const EARLIER_CODE = /(?:`[^`]*`[\s*_]*[、,，和与]?[\s*_]*)+$/;

function standsApart(text: string, start: number, end: number): boolean {
  const line = text.slice(text.lastIndexOf("\n", start - 1) + 1, start);
  const cell = line.slice(line.lastIndexOf("|") + 1);
  const lead = cell.replace(LIST_MARK, "").replace(EARLIER_CODE, "").replace(/[*_\s]+$/, "");
  const rest = text.slice(end).split(/[\n|]/, 1)[0]!.replace(/`[^`]*`/g, "").replace(/[（(][^）)]*[）)]/g, "");
  return (!lead || /[:：]$/.test(lead)) && !/[^\s*_。.，,、；;]/.test(rest);
}

export function markdownFileRefs(text: string): MarkdownFileRef[] {
  const root = parse(text);
  if (!root) return [];
  const definitions = new Map<string, string>();
  for (const node of walk(root)) {
    if (node.type === "definition" && node.identifier && node.url && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node.url);
    }
  }
  const refs: MarkdownFileRef[] = [];
  for (const node of walk(root)) {
    const url = node.url ?? definitions.get(node.identifier ?? "");
    if ((node.type === "image" || node.type === "imageReference") && url) refs.push({ kind: "image", target: url });
    else if ((node.type === "link" || node.type === "linkReference") && url) refs.push({ kind: "link", target: url });
    else if (node.type === "inlineCode" && node.value) {
      const span = offsets(node);
      refs.push({ kind: "code", target: node.value, apart: !!span && standsApart(text, ...span) });
    }
  }
  return refs;
}
