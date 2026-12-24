import { createContext, useContext, type ReactNode } from "react";

// 正文里提到一条任务的写法 `[[task:<id>]]`（shared/src/bot.ts `botTaskRef`）：Bot 回答里提到的任务都是可点的卡片
// （docs/bots.md §6）。解析时把它换成一个指向 `navi-task:<id>` 的链接节点 —— 在语法树上换，不改原文，正文里执行步骤
// 按原文偏移摆的位置（markdownLayout）不受影响；链接怎么画由宿主给（TaskRefProvider），没给的地方只写任务号。

export const TASK_REF = /\[\[task:([A-Za-z0-9_-]{1,64})\]\]/g;
const SCHEME = "navi-task:";

type MarkdownNode = { type: string; value?: string; url?: string; children?: MarkdownNode[] };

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
      if (match.index > last) children.push({ type: "text", value: child.value.slice(last, match.index) });
      children.push({ type: "link", url: `${SCHEME}${match[1]}`, children: [{ type: "text", value: match[1] }] });
      last = match.index + match[0].length;
    }
    if (last < child.value.length) children.push({ type: "text", value: child.value.slice(last) });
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

/** 正文里那一处任务引用。宿主没给画法时只留任务号，不留一个点不动的链接。 */
export function TaskRefNode({ taskId }: { taskId: string }) {
  const render = useContext(TaskRefRenderer);
  return render ? <>{render(taskId)}</> : <code>{taskId}</code>;
}
