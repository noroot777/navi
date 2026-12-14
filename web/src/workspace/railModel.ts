import type { TaskListItem } from "@navi/shared";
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
