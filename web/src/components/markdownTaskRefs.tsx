import { createContext, useContext, type ReactNode } from "react";
import { sliceText, type MarkdownNode } from "./markdownText.ts";

// 正文里提到一条任务的写法 `[[task:<id>]]`（shared/src/bot.ts `botTaskRef`）：Bot 回答里提到的任务都是可点的卡片
// （docs/bots.md §6）。解析时把它换成一个指向 `navi-task:<id>` 的链接节点 —— 在语法树上换，不改原文，正文里执行步骤
// 按原文偏移摆的位置（markdownLayout）不受影响；链接怎么画由宿主给（TaskRefProvider），没给的地方只写任务号。

const TASK_REF = /\[\[task:([A-Za-z0-9_-]{1,64})\]\]/g;
const SCHEME = "navi-task:";

function linkTaskRefs(node: MarkdownNode): void {
  if (!node.children || node.type === "link" || node.type === "linkReference") return;
  const children: MarkdownNode[] = [];
  for (const child of node.children) {
    if (child.type !== "text" || !child.value?.includes("[[task:")) {
      linkTaskRefs(child);
      children.push(child);
      continue;
    }
    let last = 0;
    for (const match of child.value.matchAll(TASK_REF)) {
      if (match.index > last) children.push(sliceText(child, last, match.index));
      last = match.index + match[0].length;
      const id = match.index + match[0].indexOf(match[1]!);
      const offsets = child.data?.offsets;
      children.push({
        type: "link", url: `${SCHEME}${match[1]}`, children: [sliceText(child, id, id + match[1]!.length)],
        ...(offsets && { data: { range: [offsets[match.index]!, offsets[last]!] } }),
      });
    }
    if (last < child.value.length) children.push(sliceText(child, last, child.value.length));
  }
  node.children = children;
}

export const remarkTaskRefs = () => linkTaskRefs;

/** 链接地址是不是一条任务引用；是就给任务 id。 */
export function taskRefOf(href: string | undefined): string | null {
  return href?.startsWith(SCHEME) ? href.slice(SCHEME.length) || null : null;
}

const TaskRefRenderer = createContext<((taskId: string) => ReactNode) | null>(null);

export function TaskRefProvider({ render, children }: { render: (taskId: string) => ReactNode; children: ReactNode }) {
  return <TaskRefRenderer.Provider value={render}>{children}</TaskRefRenderer.Provider>;
}

/** 正文里那一处任务引用。宿主没给画法时只留任务号（`children` 是正文里写的那一份），不留一个点不动的链接。 */
export function TaskRefNode({ taskId, children }: { taskId: string; children?: ReactNode }) {
  const render = useContext(TaskRefRenderer);
  return render ? <>{render(taskId)}</> : <code>{children ?? taskId}</code>;
}
