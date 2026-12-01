// 全部任务上「我还没勾掉的待办」（备忘的 todo = "open"，语义见 shared/src/task-memo.ts）。
// 侧栏行尾那枚「N 待办」标签读它；任务头底下那一条读的是那个任务自己的备忘列表（taskMemoStore.ts）。
//
// 两份数据、一个口径：开页面时整份拉一次（`GET /memo-todos`），此后本页对备忘的每一笔写
// 都由 taskMemoStore 当场转进来 —— 不转的话，在任务头上勾掉一条，侧栏那枚标签要刷新才变。
// 某个任务的备忘列表整份读到了，就拿它把这个任务的那几条整份换掉：那份更新、也更全。
//
// 不做 SSE，理由同 taskMemoStore 开头：备忘只有写它的人自己会动。
import { useEffect, useSyncExternalStore } from "react";
import { taskMemoDigestText, type TaskMemo, type TaskMemoTodoItem } from "@navi/shared/task-memo";
import { api } from "../lib/api.ts";

export type MemoTodoMap = ReadonlyMap<string, readonly TaskMemoTodoItem[]>;

const EMPTY: MemoTodoMap = new Map();

let todos: MemoTodoMap = EMPTY;
let loadState: "idle" | "loading" | "loaded" = "idle";
/**
 * 整份拉取在飞的这段时间里，本页写过哪些任务的待办。应答是发请求那一刻的快照，这几个
 * 任务以本地为准 —— 否则刚勾掉的那条会被迟到的快照原样补回来。
 */
let touchedDuringLoad: Set<string> | null = null;
const listeners = new Set<() => void>();

function publish(next: MemoTodoMap): void {
  todos = next;
  for (const listener of listeners) listener();
}

const itemOf = (memo: TaskMemo): TaskMemoTodoItem => ({
  taskId: memo.taskId,
  memoId: memo.id,
  text: taskMemoDigestText(memo.body, memo.attachments).text,
  createdAt: memo.createdAt,
});

/** 先写的在前：待办是一张清单，按记下的先后读。 */
const byCreated = (a: TaskMemoTodoItem, b: TaskMemoTodoItem) =>
  (a.createdAt !== b.createdAt ? a.createdAt.localeCompare(b.createdAt) : a.memoId.localeCompare(b.memoId));

function withTask(base: MemoTodoMap, taskId: string, items: readonly TaskMemoTodoItem[]): MemoTodoMap {
  const next = new Map(base);
  if (items.length) next.set(taskId, [...items].sort(byCreated));
  else next.delete(taskId);
  return next;
}

function writeTask(taskId: string, items: readonly TaskMemoTodoItem[]): void {
  touchedDuringLoad?.add(taskId);
  publish(withTask(todos, taskId, items));
}

/** 这个任务的备忘整份读到了：它的待办以这份为准。 */
export function replaceTaskTodos(taskId: string, memos: readonly TaskMemo[]): void {
  writeTask(taskId, memos.filter((memo) => memo.todo === "open").map(itemOf));
}

/** 一条备忘刚写成（新建、改、勾掉、勾回）：按它现在是不是没勾掉的待办，放进或摘掉。 */
export function noteMemoTodo(memo: TaskMemo): void {
  const rest = (todos.get(memo.taskId) ?? []).filter((item) => item.memoId !== memo.id);
  writeTask(memo.taskId, memo.todo === "open" ? [...rest, itemOf(memo)] : rest);
}

export function dropMemoTodo(taskId: string, memoId: string): void {
  writeTask(taskId, (todos.get(taskId) ?? []).filter((item) => item.memoId !== memoId));
}

async function load(): Promise<void> {
  loadState = "loading";
  const touched = new Set<string>();
  touchedDuringLoad = touched;
  try {
    const rows = await api.memoTodos();
    let next: MemoTodoMap = new Map();
    const grouped = new Map<string, TaskMemoTodoItem[]>();
    for (const row of rows) {
      if (touched.has(row.taskId)) continue;
      grouped.set(row.taskId, [...(grouped.get(row.taskId) ?? []), row]);
    }
    for (const [taskId, items] of grouped) next = withTask(next, taskId, items);
    for (const taskId of touched) next = withTask(next, taskId, todos.get(taskId) ?? []);
    loadState = "loaded";
    publish(next);
  } catch {
    // 读不到就先不挂待办标签；下一个订阅者挂载时再试（侧栏一般挂着，换个页面就会再来一发）。
    loadState = "idle";
  } finally {
    if (touchedDuringLoad === touched) touchedDuringLoad = null;
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** taskId → 这个任务上还没勾掉的待办（先写的在前）。没有待办的任务不在表里。 */
export function useMemoTodos(): MemoTodoMap {
  const value = useSyncExternalStore(subscribe, () => todos, () => EMPTY);
  useEffect(() => {
    if (loadState === "idle") void load();
  }, []);
  return value;
}
