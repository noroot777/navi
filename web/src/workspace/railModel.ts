import type { TaskListItem } from "@navi/shared";
import type { BotView } from "@navi/shared/bot";
import { indexWorkers, isTaskLive, spreadBucket, workersFrom } from "../lib/taskAttention.ts";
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

// 角标数的是「轮到你动」的那一堆：失败、提问、等你裁定、待验收 —— 跟铺开筛选的「需要你处理」同一个判据
// （spreadBucket 的 todo），两处数出来的才对得上。只数顶层：执行者跟着自己的调度台算。
export function attentionByProject(tasks: TaskListItem[]): Map<string, number> {
  const workers = indexWorkers(tasks);
  const counts = new Map<string, number>();
  for (const task of tasks) {
    if (task.archived || task.parentId || spreadBucket(task, workersFrom(workers, task.id)) !== "todo") continue;
    counts.set(task.projectId, (counts.get(task.projectId) ?? 0) + 1);
  }
  return counts;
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

export function badgeText(count: number): string {
  return count > 99 ? "99+" : String(count);
}
