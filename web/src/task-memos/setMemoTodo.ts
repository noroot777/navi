// 勾掉 / 勾回 / 设成待办 / 不再是待办：只改备忘的 todo 一列。任务头底下那一条和备忘面板都走它。
//
// 占的是**这条备忘的那一格**写入位（taskMemoDrafts.ts）：这条正在保存编辑的时候不叠第二发，
// 两发逆序返回会把旧值盖回去。收尾时不清草稿 —— 勾一下跟编辑框里写到一半的字无关。
import type { TaskMemoTodo } from "@navi/shared/task-memo";
import type { Notify } from "../lib/notify.ts";
import { editTaskMemo } from "./taskMemoStore.ts";
import { beginMemoWrite, finishMemoWrite } from "./taskMemoDrafts.ts";

export async function setMemoTodo(taskId: string, memoId: string, todo: TaskMemoTodo | null, notify: Notify): Promise<void> {
  const rev = beginMemoWrite(taskId, memoId);
  if (rev === null) return;
  try {
    await editTaskMemo(taskId, memoId, { todo });
  } catch (reason) {
    notify(reason instanceof Error ? reason.message : String(reason));
  } finally {
    finishMemoWrite(taskId, memoId, rev, false);
  }
}
