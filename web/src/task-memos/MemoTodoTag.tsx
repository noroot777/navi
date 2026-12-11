import { HoverTip, useHoverTip } from "../components/HoverTip.tsx";
import type { TodoTag } from "../lib/taskLook.ts";
import "../styles/memo-todo-tag.css";

// 「N 待办」那枚标签：你在备忘里记下、还没勾掉的待办。侧栏任务行行尾、「子任务」格每一行都是它，
// 指上去念前几条（记在子任务上的先说是哪条）。只是让你认得出这一条还欠着事，点了跟点整行一样。
export function MemoTodoTag({ tag, onClick }: { tag: TodoTag | null; onClick?: () => void }) {
  const tip = useHoverTip();
  if (!tag) return null;
  return (
    <>
      <span className="workspace-task-todo" onClick={onClick} {...tip.anchorProps}>{tag.count} 待办</span>
      <HoverTip at={tip.at}>{tag.lines.map((line, at) => <div key={at}>{line}</div>)}</HoverTip>
    </>
  );
}
