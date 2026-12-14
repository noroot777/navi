import type { ProjectView, TaskListItem } from "@navi/shared";
import type { BotView } from "@navi/shared/bot";
import { indexWorkers, isTaskLive, workersFrom } from "../lib/taskAttention.ts";
import type { TaskScopeKind } from "./taskScope.ts";

// 最左那条窄栏回答「在看谁」：任务模式、某个 Bot、某个项目，三选一。右边侧栏只属于选中的那一个。
// 选中 Bot 和侧栏作用域（taskScope）是两层：作用域只管项目列表看哪些行，选中 Bot 时侧栏根本不画项目列表，
// 退出 Bot 就回到原来那一档。
export type RailSubject =
  | { kind: "tasks" }
  | { kind: "project"; projectId: string | null }
  | { kind: "bot"; botId: string };

export function railSubject(scopeKind: TaskScopeKind, projectId: string | null, botId: string | null): RailSubject {
  if (botId) return { kind: "bot", botId };
  return scopeKind === "tasks" ? { kind: "tasks" } : { kind: "project", projectId };
}

// 「在干活」：它自己正在回合里，或者它派出去的任务还有在跑的。
export function busyBots(bots: BotView[], tasks: TaskListItem[]): Set<string> {
  const byTask = new Map(bots.map((bot) => [bot.taskId, bot.id] as const));
  const busy = new Set(bots.filter((bot) => bot.conversationStatus === "running" || bot.conversationStatus === "queued").map((bot) => bot.id));
  const workers = indexWorkers(tasks);
  for (const task of tasks) {
    const botId = task.dispatchedBy ? byTask.get(task.dispatchedBy) : undefined;
    if (botId && !task.archived && isTaskLive(task, workersFrom(workers, task.id))) busy.add(botId);
  }
  return busy;
}

// 窄栏只摆最近有动静的项目，其余叠进最底下那个文件夹。「动静」= 这个项目里任何一条任务（含执行者、已归档的）
// 最后一次更新，没有任务的看项目建了多久 —— 新建的项目先摆着。一有新任务它就自己回到外面。
export const QUIET_AFTER_DAYS = 14;

export function quietProjects(projects: Pick<ProjectView, "id" | "createdAt">[], tasks: Pick<TaskListItem, "projectId" | "updatedAt">[], now: number): Set<string> {
  const latest = new Map(projects.map((project) => [project.id, Date.parse(project.createdAt) || 0]));
  for (const task of tasks) {
    const seen = latest.get(task.projectId);
    const at = Date.parse(task.updatedAt);
    if (seen !== undefined && at > seen) latest.set(task.projectId, at);
  }
  const cutoff = now - QUIET_AFTER_DAYS * 86_400_000;
  return new Set([...latest].filter(([, at]) => at < cutoff).map(([id]) => id));
}

// 只拖得动外面那一串；拖完把它们按新顺序填回整份个人顺序里原来属于它们的那几个位置，文件夹里的不挪。
export function mergeLooseOrder(full: string[], loose: string[]): string[] {
  const movable = new Set(loose);
  const next = loose[Symbol.iterator]();
  return full.map((id) => (movable.has(id) ? next.next().value ?? id : id));
}
