import { useCallback, useEffect, useRef, useState } from "react";
import type { ProjectView, ServerEvent, TaskListItem } from "@navi/shared";
import { api } from "../lib/api.ts";
import { ApiError } from "../lib/apiClient.ts";
import { CATCH_UP_DEADLINE_MS, CATCH_UP_RETRY_MS } from "../lib/catchUp.ts";
import { useServerEvents } from "../lib/events.ts";
import { deriveTaskStatusIndicator } from "../lib/taskLook.ts";
import { TaskStatusDot } from "../components/TaskStatusDot.tsx";
import { ProjectAvatar } from "../workspace/ProjectAvatar.tsx";

// Bot 派出的任务在两处出现（docs/bots.md §7）：对话里那张卡片（项目头像、标题、项目名、状态点），
// 侧栏按天列的那一行（行首项目小头像）。都点得进任务。

type Shown = Pick<TaskListItem, "id" | "title" | "projectId"> & Partial<TaskListItem>;

function StatusMark({ task }: { task: Shown }) {
  // 做完的也亮（当作没读过）：卡片要一眼看出它落在哪一档，跟侧栏「读过就不亮」不是一回事。
  const indicator = task.status ? deriveTaskStatusIndicator(task as TaskListItem, [], true) : null;
  return indicator ? <TaskStatusDot indicator={indicator} surface="workspace" small /> : <i className="bot-task-dot-empty" aria-hidden="true" />;
}

/** task：undefined = 还在读；null = 删了或看不到。 */
export function BotTaskCard({ task, project, onOpen }: { task: Shown | null | undefined; project: Pick<ProjectView, "id" | "name"> | null; onOpen: () => void }) {
  return (
    <button type="button" className="bot-task-card" onClick={onOpen} disabled={!task}>
      {project ? <ProjectAvatar project={project} size="small" /> : <span className="bot-task-card-noproject" aria-hidden="true" />}
      <span className="bot-task-card-title">{task ? task.title || "未命名任务" : task === null ? "任务不在了或看不到" : "…"}</span>
      {project && <span className="bot-task-card-project">{project.name}</span>}
      {task && <StatusMark task={task} />}
    </button>
  );
}

export function BotTaskRow({ task, project, on, onOpen }: { task: TaskListItem; project: Pick<ProjectView, "id" | "name"> | null; on: boolean; onOpen: () => void }) {
  return (
    <button type="button" className={`bot-task-row${on ? " is-on" : ""}`} aria-current={on || undefined} onClick={onOpen}>
      {project ? <ProjectAvatar project={project} size="small" /> : <span className="bot-task-card-noproject" aria-hidden="true" />}
      <span className="bot-task-row-title">{task.title || "未命名任务"}</span>
      <StatusMark task={task} />
    </button>
  );
}

/** 「今天 / 昨天 / 12月11日」：day 是本机时区的 YYYY-MM-DD。 */
export function dayLabel(day: string, now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const local = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  if (day === local(now)) return "今天";
  if (day === local(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))) return "昨天";
  const [year, month, date] = day.split("-").map(Number);
  return year === now.getFullYear() ? `${month}月${date}日` : `${year}年${month}月${date}日`;
}

/**
 * 正文里提到的任务现读：先看手上已有的（任务列表、派过的那几条），没有的再单独取。只有服务端明说「没有 / 看不到」
 * （404、403）才记成 null 不再问；断网、5xx、超时只是这一次没读到，隔一会儿再取。
 *
 * 单独取来的那几条守 useBotSnapshot 那条不变量：每一次作废都跟着一趟读。它们的事件（整份的、只带状态 / 阶段 / 标题 /
 * 提问的）先把带来的改上去，再作废、重读那一条 —— 局部事件不带的字段只有读得回来；重连时全部重读，断线那段的变化
 * 事件补不回来。每条各读各的、各自限时：一条挂住不耽误别的显示。
 */
export function useTaskLookup(known: readonly TaskListItem[], wanted: readonly string[]) {
  const [fetched, setFetched] = useState<ReadonlyMap<string, TaskListItem | null>>(new Map());
  // 读到过、之后又被作废的；还在 fetched 里照常显示，等重读落地换掉。
  const [stale, setStale] = useState<ReadonlySet<string>>(new Set());
  // 作废和失败都要「再看一遍该读哪些」，due 的字面不一定变，靠它推一下。
  const [round, setRound] = useState(0);
  const inflight = useRef(new Map<string, AbortController>());
  const retry = useRef(0);
  const fetchedRef = useRef(fetched);
  fetchedRef.current = fetched;
  const due = [...new Set(wanted)].filter((id) => !known.some((task) => task.id === id) && (!fetched.has(id) || stale.has(id))).sort().join(",");

  useEffect(() => {
    if (!due) return;
    for (const id of due.split(",")) {
      if (inflight.current.has(id)) continue;
      const controller = new AbortController();
      inflight.current.set(id, controller);
      const deadline = window.setTimeout(() => controller.abort(), CATCH_UP_DEADLINE_MS);
      void api.task(id, controller.signal).then(
        (task): TaskListItem | null | undefined => task,
        (reason) => reason instanceof ApiError && (reason.status === 404 || reason.status === 403) ? null : undefined,
      ).then((result) => {
        window.clearTimeout(deadline);
        // 读的路上被作废（事件、重连、卸载）：那边已经撤掉这一趟、安排了下一趟。
        if (inflight.current.get(id) !== controller) return;
        inflight.current.delete(id);
        if (result === undefined) {
          window.clearTimeout(retry.current);
          retry.current = window.setTimeout(() => setRound((value) => value + 1), CATCH_UP_RETRY_MS);
          return;
        }
        setFetched((current) => new Map(current).set(id, result));
        setStale((current) => current.has(id) ? new Set([...current].filter((other) => other !== id)) : current);
      });
    }
  }, [due, round]);
  useEffect(() => () => {
    window.clearTimeout(retry.current);
    for (const controller of inflight.current.values()) controller.abort();
    inflight.current.clear();
  }, []);

  const invalidate = useCallback((ids: readonly string[]) => {
    if (!ids.length) return;
    for (const id of ids) {
      inflight.current.get(id)?.abort();
      inflight.current.delete(id);
    }
    setStale((current) => new Set([...current, ...ids]));
    setRound((value) => value + 1);
  }, []);
  const connected = useServerEvents(useCallback((event: ServerEvent) => {
    const id = event.type === "task.created" || event.type === "task.updated" ? event.task.id
      : event.type === "task.status" || event.type === "task.stage" || event.type === "task.title" || event.type === "task.question" ? event.taskId
        : null;
    if (!id || !fetchedRef.current.has(id)) return;
    const patch = (key: string, change: (task: TaskListItem) => TaskListItem) =>
      setFetched((current) => {
        const task = current.get(key);
        return task ? new Map(current).set(key, change(task)) : current;
      });
    if (event.type === "task.created" || event.type === "task.updated") patch(id, () => event.task);
    else if (event.type === "task.status") patch(id, (task) => ({ ...task, status: event.status, updatedAt: event.updatedAt }));
    else if (event.type === "task.stage") patch(id, (task) => ({ ...task, stage: event.stage, updatedAt: event.updatedAt }));
    else if (event.type === "task.title") patch(id, (task) => ({ ...task, title: event.title, updatedAt: event.updatedAt }));
    invalidate([id]);
  }, [invalidate]));
  useEffect(() => {
    if (connected) invalidate([...fetchedRef.current.keys()]);
  }, [connected, invalidate]);
  return (id: string): TaskListItem | null | undefined => known.find((task) => task.id === id) ?? fetched.get(id);
}
