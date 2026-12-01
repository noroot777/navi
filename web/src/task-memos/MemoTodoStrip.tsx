// 任务头底下那一条：这个任务上还没勾掉的待办（备忘里勾了「存成待办」的那几条）。
//
// 待办写在右边的备忘面板里，可面板常常是收着的、或者开在别的格上 —— 记下的事要是只躺在
// 那里，就跟没记一样。所以没勾掉的挂在标题底下，一眼就在；勾掉就从这里消失（面板里留着、
// 灰掉）。点字去面板里看全文，点框直接勾掉。一条都没有就整条不画。
import { Check } from "@phosphor-icons/react";
import type { TaskMemo } from "@navi/shared/task-memo";
import { taskMemoDigestText } from "@navi/shared/task-memo";
import type { Notify } from "../lib/notify.ts";
import { highlightTaskMemo, useTaskMemos } from "./taskMemoStore.ts";
import { useTaskMemoDrafts } from "./taskMemoDrafts.ts";
import { setMemoTodo } from "./setMemoTodo.ts";

/** 最多露几条。再多就把会话往下挤了，剩下的收成一句「还有 N 条」。 */
const SHOWN = 3;

const oneLine = (memo: TaskMemo) => taskMemoDigestText(memo.body, memo.attachments).text.replace(/\s+/g, " ").trim();

export function MemoTodoStrip({ taskId, openTab, notify }: {
  taskId: string;
  /** InspectorHost 给的切格函数：点字切到 "memos"。 */
  openTab: (tabId: string) => void;
  notify: Notify;
}) {
  const { memos } = useTaskMemos(taskId);
  const { pendingOn } = useTaskMemoDrafts(taskId);
  // 先写的在前，跟侧栏那枚「N 待办」标签指上去念的顺序一样。
  const open = memos
    .filter((memo) => memo.todo === "open")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  if (!open.length) return null;
  const reveal = (memoId: string) => {
    highlightTaskMemo(taskId, memoId);
    openTab("memos");
  };
  return (
    <ul className="memo-todo-strip" aria-label="待办">
      {open.slice(0, SHOWN).map((memo) => {
        // 在飞的那一下先画成勾上：几十毫秒后它就从这里消失，不让人以为没点中再点一次。
        const busy = pendingOn(memo.id);
        return (
          <li key={memo.id}>
            <button
              type="button"
              className="memo-todo-check"
              role="checkbox"
              aria-checked={busy}
              aria-label="勾掉这条待办"
              disabled={busy}
              onClick={() => void setMemoTodo(taskId, memo.id, "done", notify)}
            >
              {busy && <Check weight="bold" aria-hidden="true" />}
            </button>
            <button type="button" className="memo-todo-strip__text" onClick={() => reveal(memo.id)}>
              {oneLine(memo)}
            </button>
          </li>
        );
      })}
      {open.length > SHOWN && (
        <li>
          <button type="button" className="memo-todo-strip__more" onClick={() => reveal(open[SHOWN].id)}>
            还有 {open.length - SHOWN} 条待办
          </button>
        </li>
      )}
    </ul>
  );
}
