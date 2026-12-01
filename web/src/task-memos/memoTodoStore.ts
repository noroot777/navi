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
 * 整份拉取在飞的这段时间里，本页又知道了些什么。应答是发请求那一刻的快照，回来时要把这些
 * 叠上去，否则刚勾掉的那条会被迟到的快照原样补回来。
 *
 * 两样分开记，因为它们说明的事不一样（独立审查第 1 轮第 2 条）：
 *  · `whole` —— 这个任务的备忘**整份**读到了：它的待办以本地为准，快照里这个任务的行全不要；
 *  · `memos` —— 只写了**一条**（新建、改、勾、删）：只说明这一条现在是什么样，这个任务别的
 *    待办本地未必有（比如任务列表还没读到就先记了一条），所以快照里其余几条照收，只把这一条换掉。
 * 拿「写过这个任务」当「本地有这个任务的全部」，就会在加载中记一条新的时把原来那几条吞掉。
 */
type PendingLocal = {
  whole: Set<string>;
  memos: Map<string, { taskId: string; item: TaskMemoTodoItem | null }>;
};
let pendingLocal: PendingLocal | null = null;

/** 整份拉取连着失败了几次：下一次重试按它退避。 */
let failures = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
const RETRY_BASE_MS = 2_000;
const RETRY_MAX_MS = 60_000;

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

/** 这个任务的备忘整份读到了：它的待办以这份为准。 */
export function replaceTaskTodos(taskId: string, memos: readonly TaskMemo[]): void {
  pendingLocal?.whole.add(taskId);
  publish(withTask(todos, taskId, memos.filter((memo) => memo.todo === "open").map(itemOf)));
}

function writeMemo(taskId: string, memoId: string, item: TaskMemoTodoItem | null): void {
  pendingLocal?.memos.set(memoId, { taskId, item });
  const rest = (todos.get(taskId) ?? []).filter((row) => row.memoId !== memoId);
  publish(withTask(todos, taskId, item ? [...rest, item] : rest));
}

/** 一条备忘刚写成（新建、改、勾掉、勾回）：按它现在是不是没勾掉的待办，放进或摘掉。 */
export function noteMemoTodo(memo: TaskMemo): void {
  writeMemo(memo.taskId, memo.id, memo.todo === "open" ? itemOf(memo) : null);
}

export function dropMemoTodo(taskId: string, memoId: string): void {
  writeMemo(taskId, memoId, null);
}

/** 快照 + 拉取期间本地知道的那些（见 PendingLocal）。 */
function merge(rows: readonly TaskMemoTodoItem[], local: PendingLocal): MemoTodoMap {
  const grouped = new Map<string, TaskMemoTodoItem[]>();
  const put = (item: TaskMemoTodoItem) => grouped.set(item.taskId, [...(grouped.get(item.taskId) ?? []), item]);
  for (const row of rows) {
    if (local.whole.has(row.taskId) || local.memos.has(row.memoId)) continue;
    put(row);
  }
  for (const { taskId, item } of local.memos.values()) {
    if (item && !local.whole.has(taskId)) put(item);
  }
  for (const taskId of local.whole) grouped.set(taskId, [...(todos.get(taskId) ?? [])]);
  let next: MemoTodoMap = new Map();
  for (const [taskId, items] of grouped) next = withTask(next, taskId, items);
  return next;
}

async function load(): Promise<void> {
  loadState = "loading";
  const local: PendingLocal = { whole: new Set(), memos: new Map() };
  pendingLocal = local;
  try {
    const rows = await api.memoTodos();
    failures = 0;
    loadState = "loaded";
    publish(merge(rows, local));
  } catch {
    // 读不到就先不挂标签，但**不能就此停下**：侧栏一直挂着，没有第二次挂载来再试，
    // 一次 503 就让没点开过的任务一直缺标签到整页刷新（独立审查第 1 轮第 3 条）。
    // 退避着自己重试；网络回来、窗口回到前台时也立刻再试（见 useMemoTodos）。
    loadState = "idle";
    failures += 1;
    scheduleRetry();
  } finally {
    if (pendingLocal === local) pendingLocal = null;
  }
}

function scheduleRetry(): void {
  if (retryTimer !== undefined) clearTimeout(retryTimer);
  const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (failures - 1));
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    // 没人看了就不白拉：下一个订阅者挂载时会自己起一发。
    if (listeners.size) ensureMemoTodosLoaded();
  }, delay);
}

/** 还没读到（从没读过，或上一发失败了）就起一发；在读或读到了都不动。 */
export function ensureMemoTodosLoaded(): void {
  if (loadState !== "idle") return;
  if (retryTimer !== undefined) {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  }
  void load();
}

export const getMemoTodos = (): MemoTodoMap => todos;

export function subscribeMemoTodos(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** taskId → 这个任务上还没勾掉的待办（先写的在前）。没有待办的任务不在表里。 */
export function useMemoTodos(): MemoTodoMap {
  const value = useSyncExternalStore(subscribeMemoTodos, getMemoTodos, () => EMPTY);
  useEffect(() => {
    ensureMemoTodosLoaded();
    // 上一发失败了的话，网络回来 / 窗口回到前台就别等退避计时，当场再试。
    const retry = () => ensureMemoTodosLoaded();
    const visible = () => { if (document.visibilityState === "visible") ensureMemoTodosLoaded(); };
    window.addEventListener("online", retry);
    window.addEventListener("focus", retry);
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.removeEventListener("online", retry);
      window.removeEventListener("focus", retry);
      document.removeEventListener("visibilitychange", visible);
    };
  }, []);
  return value;
}
