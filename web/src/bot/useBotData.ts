import { useMemo, useRef } from "react";
import type { ServerEvent, Task, TaskListItem } from "@navi/shared";
import type { BotDispatchedDay, BotLastLine, BotView } from "@navi/shared/bot";
import type { BotMemoryTurnSummary } from "@navi/shared/bot-memory";
import { api } from "../lib/api.ts";
import { useBotSnapshot } from "./useBotSnapshot.ts";

// Bot 页面要读的四样（docs/bots.md §7）：对话那条任务本身、它派过的任务、对话里最后一句、每个回合记住了几条。
// 都走 useBotSnapshot：首读、断线重连、相关事件到了各读一趟，晚回来的旧读取盖不掉更新的事件，旧 Bot 的响应写不进新 Bot。

/** 对话那条任务（任务列表不收它，lib/useTasks.ts）：整份 Task，跟着它自己的事件走。 */
export function useBotTask(taskId: string): Task | null {
  return useBotSnapshot<Task>(taskId, () => api.task(taskId), (event) => {
    if ((event.type === "task.created" || event.type === "task.updated") && event.task.id === taskId) return () => event.task;
    if (event.type === "task.status" && event.taskId === taskId) {
      return (current) => ({
        ...current, status: event.status, updatedAt: event.updatedAt,
        ...(event.startedAt !== undefined ? { startedAt: event.startedAt } : {}),
        ...(event.endedAt !== undefined ? { endedAt: event.endedAt } : {}),
        ...(event.liveSince !== undefined ? { liveSince: event.liveSince } : {}),
      });
    }
    return null;
  }).value;
}

/** 它派过的任务，按天分组（新的在前）。派出的任务一有动静就重读：状态点、标题都跟着走。 */
export function useBotDispatched(bot: Pick<BotView, "id" | "taskId">): { days: BotDispatchedDay<TaskListItem>[]; ready: boolean } {
  const known = useRef<ReadonlySet<string>>(new Set());
  const snapshot = useBotSnapshot(bot.id, (signal) => api.botDispatched(bot.id, signal), (event: ServerEvent) => {
    const touched = event.type === "task.created" || event.type === "task.updated"
      ? event.task.dispatchedBy === bot.taskId || known.current.has(event.task.id)
      : (event.type === "task.status" || event.type === "task.stage" || event.type === "task.title" || event.type === "task.question") && known.current.has(event.taskId);
    return touched ? "reread" : null;
  });
  known.current = useMemo(() => new Set(snapshot.value?.flatMap((day) => day.tasks.map((task) => task.id)) ?? []), [snapshot.value]);
  return { days: snapshot.value ?? [], ready: snapshot.value !== null };
}

/** 对话里最后说的一句（侧栏对话入口那一行）：对话里有人说话、回合收口时重读。 */
export function useBotLastLine(bot: Pick<BotView, "id" | "taskId">): BotLastLine | null {
  return useBotSnapshot(bot.id, (signal) => api.botLastLine(bot.id, signal), (event) =>
    (event.type === "conversation.turn" || event.type === "conversation.redacted" || event.type === "task.status") && event.taskId === bot.taskId
      ? "reread" : null).value;
}

export const memoryTurnKey = (sessionId: string, turnStartedAt: string) => `${sessionId}|${turnStartedAt}`;

/** 每个回合记住 / 改了几条（回复下面那行淡字）。记忆一动（bot.memory）就重读。 */
export function useBotMemoryTurns(botId: string): ReadonlyMap<string, BotMemoryTurnSummary> {
  const rows = useBotSnapshot(botId, () => api.botMemoryTurns(botId), (event) =>
    event.type === "bot.memory" && event.botId === botId ? "reread" : null).value;
  return useMemo(() => rows ? new Map(rows.map((row) => [memoryTurnKey(row.sessionId, row.turnStartedAt), row])) : EMPTY, [rows]);
}

const EMPTY: ReadonlyMap<string, BotMemoryTurnSummary> = new Map();
