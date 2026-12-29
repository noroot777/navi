import { isNetworkDestination } from "@navi/shared/markdown-images";
import type { FileContent } from "../lib/apiTypes.ts";
import { isAudioPath, isVideoPath } from "../task-detail/utils.ts";
import { isLocalOpenHref, unavailableImage } from "./markdownPolicy.ts";
import type { MarkdownNode } from "./markdownText.ts";

// 存下来的成品文档：里面写到的本机文件，照存的时候记下的那张表（server/src/deliverable-copy.ts）换成存下的那一份的
// 地址；表里没有的只剩文字。同样的字，写成链接和写成行内代码指的可以是两个文件，各查各的表。在渲染之前换完，后面认路径、交给本机打开的那几条路就都碰不到原来的位置。

export type SavedLinks = NonNullable<FileContent["links"]>;

type Node = MarkdownNode & { identifier?: string; alt?: string | null; children?: Node[] };

/** 网址、页内锚点照旧。navi 自己的「用本机程序打开」地址指的是本机文件。 */
const isElsewhere = (url: string) => url.startsWith("#")
  || (isNetworkDestination(url) && !/^file:/i.test(url) && !isLocalOpenHref(url));

export const remarkSavedRefs = (links: SavedLinks) => () => (tree: Node): void => {
  const definitions = new Map<string, string>();
  const define = (node: Node): void => {
    if (node.type === "definition" && node.identifier && node.url !== undefined && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    node.children?.forEach(define);
  };
  define(tree);

  const addressOf = (table: keyof SavedLinks, written: string) => (Object.hasOwn(links[table], written) ? links[table][written]!.split("/").map(encodeURIComponent).join("/") : null);
  const convert = (node: Node, inLink: boolean): Node[] => {
    const link = node.type === "link" || node.type === "linkReference";
    const children = node.children?.flatMap((child) => convert(child, inLink || link));
    const kept = children ? { ...node, children } : node;
    if (node.type === "inlineCode") {
      const address = inLink ? null : addressOf("code", node.value ?? "");
      return address ? [{ type: "link", url: address, children: [node], position: node.position }] : [node];
    }
    const image = node.type === "image" || node.type === "imageReference";
    const url = link || image ? node.url ?? definitions.get(node.identifier ?? "") : undefined;
    if (url === undefined || isElsewhere(url)) return [kept];
    const address = addressOf("href", url);
    if (link) return address ? [{ ...kept, type: "link", url: address + (/#.*$/.exec(url)?.[0] ?? "") }] : children ?? [];
    if (!address && (isVideoPath(url) || isAudioPath(url))) return [{ type: "text", value: node.alt || url }];
    return [{ ...kept, type: "image", url: address ?? unavailableImage(url) }];
  };
  tree.children = tree.children?.flatMap((child) => convert(child, false));
};
