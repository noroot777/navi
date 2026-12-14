import { useCallback, useEffect, useState } from "react";
import type { ProjectView, ServerEvent, TaskListItem } from "@navi/shared";
import { api } from "../lib/api.ts";
import { ApiError } from "../lib/apiClient.ts";
import { CATCH_UP_RETRY_MS } from "../lib/catchUp.ts";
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
 * 正文里提到的任务现读：先看手上已有的（任务列表、派过的那几条），没有的再单独取一次。只有服务端明说「没有 / 看不到」
 * （404、403）才记成 null 不再问；断网、5xx 这类只是这一次没读到，隔一会儿再取。单独取来的那几条跟着它们自己的事件更新。
 */
export function useTaskLookup(known: readonly TaskListItem[], wanted: readonly string[]) {
  const [fetched, setFetched] = useState<ReadonlyMap<string, TaskListItem | null>>(new Map());
  const [attempt, setAttempt] = useState(0);
  const missing = wanted.filter((id) => !known.some((task) => task.id === id) && !fetched.has(id));
  const missingKey = [...new Set(missing)].sort().join(",");
  useEffect(() => {
    if (!missingKey) return;
    let alive = true;
    let timer = 0;
    void Promise.all(missingKey.split(",").map(async (id): Promise<[string, TaskListItem | null | undefined]> => {
      try {
        return [id, await api.task(id)];
      } catch (reason) {
        return [id, reason instanceof ApiError && (reason.status === 404 || reason.status === 403) ? null : undefined];
      }
    })).then((rows) => {
      if (!alive) return;
      const settled = rows.filter((row): row is [string, TaskListItem | null] => row[1] !== undefined);
      if (settled.length) setFetched((current) => new Map([...current, ...settled]));
      if (settled.length < rows.length) timer = window.setTimeout(() => setAttempt((value) => value + 1), CATCH_UP_RETRY_MS);
    });
    return () => { alive = false; window.clearTimeout(timer); };
  }, [missingKey, attempt]);
  useServerEvents(useCallback((event: ServerEvent) => {
    if (event.type === "task.created" || event.type === "task.updated") {
      setFetched((current) => current.has(event.task.id) ? new Map(current).set(event.task.id, event.task) : current);
    } else if (event.type === "task.status") {
      setFetched((current) => {
        const task = current.get(event.taskId);
        return task ? new Map(current).set(event.taskId, { ...task, status: event.status }) : current;
      });
    }
  }, []));
  return (id: string): TaskListItem | null | undefined => known.find((task) => task.id === id) ?? fetched.get(id);
}
