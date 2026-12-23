import { dirMentionPath, linkFilePath } from "./fileLinkTarget.ts";
import { isDocumentRelative } from "./markdownPolicy.ts";

// 正文常常先交代一个目录、再写它底下的相对路径：「文件都在 `docs` 下：`design/a.html`、
// `plans/b.md`」。只按工作区根去找，这几份就一份都找不到。所以根上没有的，再到同一份正文里
// 提到过的那些目录下找一遍——这里只负责按远近排出「该到哪几个目录下找」，那里面到底有没有
// 这份文件仍然由服务端答（lib/taskFileLocator.ts 的 `watchUnder`）。

type HastNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
  data?: Record<string, unknown>;
};

type Mention = { text: string } | { href: string };
/** 这份正文里的全部行内代码和链接（按出现顺序，各处共用同一个数组），以及自己是第几个。 */
export type Mentions = { all: readonly Mention[]; at: number };

/** 往外找到这么多个就停：一份长正文里能有上百处行内代码，隔得太远的也说不上「在它下面」。 */
const MAX_DIRS = 40;

const textOf = (node: HastNode): string => (
  node.type === "text" ? node.value ?? "" : (node.children ?? []).map(textOf).join("")
);

/** 给每处行内代码记上它在正文里的前后文（挂在 `node.data` 上，不进 DOM）。 */
export function rehypeMentions() {
  return (tree: HastNode): void => {
    const all: Mention[] = [];
    const visit = (node: HastNode, inLink: boolean) => {
      // 围栏代码块里的不是「提到一个文件」。
      if (node.tagName === "pre") return;
      const link = node.tagName === "a";
      if (link && typeof node.properties?.href === "string") all.push({ href: node.properties.href });
      if (node.tagName === "code") {
        // 链接里的代码已经写明了去处，不替它另找。
        if (!inLink) node.data = { ...node.data, mentions: { all, at: all.length } satisfies Mentions };
        all.push({ text: textOf(node) });
        return;
      }
      for (const child of node.children ?? []) visit(child, inLink || link);
    };
    visit(tree, false);
  };
}

export const mentionsOf = (node: unknown): Mentions | undefined => (
  (node as HastNode | undefined)?.data?.mentions as Mentions | undefined
);

/** 该到哪些目录下找：前文里最近的排最前，前文没有再看后文（「……都在 `docs` 下」写在末尾的）。 */
export function mentionedDirPaths({ all, at }: Mentions, taskId: string, baseDir: string | null): string[] {
  const dirs = new Set<string>();
  for (const mention of [...all.slice(0, at).reverse(), ...all.slice(at + 1)]) {
    const path = "text" in mention
      ? dirMentionPath(mention.text, taskId)
      : baseDir === null && isDocumentRelative(mention.href) ? null : linkFilePath(mention.href, taskId, baseDir ?? "");
    if (path) dirs.add(path);
    if (dirs.size >= MAX_DIRS) break;
  }
  return [...dirs];
}
