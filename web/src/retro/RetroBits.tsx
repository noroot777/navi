import type { TaskListItem } from "@navi/shared";
import type { RetroTaskRef } from "@navi/shared/retro";
import { TaskStatusDot } from "../components/TaskStatusDot.tsx";
import { deriveTaskStatusIndicator, type TaskStatusIndicator } from "../lib/taskLook.ts";
import { ProjectAvatar } from "../workspace/ProjectAvatar.tsx";
import { splitHits } from "./retroModel.ts";

// 回顾页几块共用的小零件：命中高亮、项目名牌、任务的状态点。

/** 一段字里命中搜索词的地方套上 <mark>。 */
export function Hl({ text, terms }: { text: string; terms: string[] }) {
  const parts = splitHits(text, terms);
  if (parts.length === 1) return <>{text}</>;
  return <>{parts.map((part, index) => (index % 2 ? <mark key={index}>{part}</mark> : part))}</>;
}

/** 看好几个项目时，每件事、每条决策前面写上项目名，带一块和侧栏头像同色的小方块。 */
export function ProjectTag({ project }: { project: { id: string; name: string } }) {
  return (
    <span className="retro-proj">
      <ProjectAvatar project={project} size="dot" />
      {project.name}
    </span>
  );
}

export type RetroTaskInfo = { title: string; indicator: TaskStatusIndicator | null; exists: boolean };

// 回顾里提到的任务现在怎么样：本页任务列表里有就照侧栏同一套判据（lib/taskLook），没有（别的机器上
// 的、刚被删的）就按回顾接口带回来的状态粗分一下。两边都没有 = 任务已经不在了。
function indicatorFromStatus(status: string): TaskStatusIndicator | null {
  if (status === "running" || status === "awaiting_review") return "active";
  if (status === "queued") return "queued";
  if (status === "paused") return "attention";
  if (status === "failed") return "error";
  if (status === "backlog") return "pending";
  return null;
}

export function taskInfoLookup(live: TaskListItem[], refs: Record<string, RetroTaskRef>) {
  const byId = new Map(live.map((task) => [task.id, task]));
  return (taskId: string): RetroTaskInfo => {
    const task = byId.get(taskId);
    if (task) return { title: task.title, indicator: deriveTaskStatusIndicator(task), exists: true };
    const ref = refs[taskId];
    if (ref) return { title: ref.title, indicator: indicatorFromStatus(ref.status), exists: true };
    return { title: "已删除的任务", indicator: null, exists: false };
  };
}

export function TaskDot({ indicator }: { indicator: TaskStatusIndicator | null }) {
  return indicator && indicator !== "pending"
    ? <TaskStatusDot indicator={indicator} surface="workspace" />
    : <i className="retro-dot-idle" aria-hidden="true" />;
}
