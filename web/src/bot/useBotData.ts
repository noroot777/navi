import { useCallback, useEffect, useMemo, useState } from "react";
import type { ServerEvent, Task, TaskListItem } from "@navi/shared";
import type { BotDispatchedDay, BotLastLine, BotView } from "@navi/shared/bot";
import type { BotMemoryTurnSummary } from "@navi/shared/bot-memory";
import { api } from "../lib/api.ts";
import { useServerEvents } from "../lib/events.ts";
import { useCatchUp, useCatchUpLink } from "../lib/useCatchUp.ts";

// Bot 页面要读的三样（docs/bots.md §7）：对话那条任务本身、它派过的任务、每个回合记住了几条。
// 三样都走同一套追平（lib/useCatchUp.ts）：首读、断线重连、相关事件到了各读一趟，旧 Bot 的响应写不进新 Bot。

/** 对话那条任务（任务列表不收它，lib/useTasks.ts）：整份 Task，跟着它自己的事件走。 */
export function useBotTask(taskId: string): Task | null {
  const [task, setTask] = useState<Task | null>(null);
  useEffect(() => setTask(null), [taskId]);
  const refetch = useCallback(async (signal: AbortSignal) => {
    try {
      const loaded = await api.task(taskId);
      if (!signal.aborted) setTask(loaded);
      return true;
    } catch {
      return false;
    }
  }, [taskId]);
  const catchUp = useCatchUp(refetch, taskId);
  useEffect(() => { void catchUp.run(); }, [catchUp]);
  const connected = useServerEvents(useCallback((event: ServerEvent) => {
    if ((event.type === "task.created" || event.type === "task.updated") && event.task.id === taskId) setTask(event.task);
    else if (event.type === "task.status" && event.taskId === taskId) {
      setTask((current) => current && {
        ...current, status: event.status, updatedAt: event.updatedAt,
        ...(event.startedAt !== undefined ? { startedAt: event.startedAt } : {}),
        ...(event.endedAt !== undefined ? { endedAt: event.endedAt } : {}),
        ...(event.liveSince !== undefined ? { liveSince: event.liveSince } : {}),
      });
    }
  }, [taskId]));
  useCatchUpLink(catchUp, connected);
  return task;
}

/** 它派过的任务，按天分组（新的在前）。派出的任务一有动静就重读：状态点、标题都跟着走。 */
export function useBotDispatched(bot: Pick<BotView, "id" | "taskId">): { days: BotDispatchedDay<TaskListItem>[]; ready: boolean } {
  const [state, setState] = useState<{ botId: string; days: BotDispatchedDay<TaskListItem>[] } | null>(null);
  const refetch = useCallback(async (signal: AbortSignal) => {
    try {
      const days = await api.botDispatched(bot.id, signal);
      if (!signal.aborted) setState({ botId: bot.id, days });
      return true;
    } catch {
      return false;
    }
  }, [bot.id]);
  const catchUp = useCatchUp(refetch, bot.id);
  useEffect(() => { void catchUp.run(); }, [catchUp]);
  const ids = useMemo(() => new Set(state?.days.flatMap((day) => day.tasks.map((task) => task.id)) ?? []), [state]);
  const connected = useServerEvents(useCallback((event: ServerEvent) => {
    const touched = event.type === "task.created" || event.type === "task.updated"
      ? event.task.dispatchedBy === bot.taskId || ids.has(event.task.id)
      : (event.type === "task.status" || event.type === "task.stage" || event.type === "task.title" || event.type === "task.question") && ids.has(event.taskId);
    if (touched) void catchUp.run();
  }, [bot.taskId, catchUp, ids]));
  useCatchUpLink(catchUp, connected);
  const current = state?.botId === bot.id ? state : null;
  return { days: current?.days ?? [], ready: !!current };
}

/** 对话里最后说的一句（侧栏对话入口那一行）：对话里有人说话、回合收口时重读。 */
export function useBotLastLine(bot: Pick<BotView, "id" | "taskId">): BotLastLine | null {
  const [state, setState] = useState<{ botId: string; line: BotLastLine | null } | null>(null);
  const refetch = useCallback(async (signal: AbortSignal) => {
    try {
      const line = await api.botLastLine(bot.id, signal);
      if (!signal.aborted) setState({ botId: bot.id, line });
      return true;
    } catch {
      return false;
    }
  }, [bot.id]);
  const catchUp = useCatchUp(refetch, bot.id);
  useEffect(() => { void catchUp.run(); }, [catchUp]);
  const connected = useServerEvents(useCallback((event: ServerEvent) => {
    if ((event.type === "conversation.turn" || event.type === "conversation.redacted" || event.type === "task.status") && event.taskId === bot.taskId) {
      void catchUp.run();
    }
  }, [bot.taskId, catchUp]));
  useCatchUpLink(catchUp, connected);
  return state?.botId === bot.id ? state.line : null;
}

export const memoryTurnKey = (sessionId: string, turnStartedAt: string) => `${sessionId}|${turnStartedAt}`;

/** 每个回合记住 / 改了几条（回复下面那行淡字）。记忆一动（bot.memory）就重读。 */
export function useBotMemoryTurns(botId: string): ReadonlyMap<string, BotMemoryTurnSummary> {
  const [state, setState] = useState<{ botId: string; turns: Map<string, BotMemoryTurnSummary> } | null>(null);
  const refetch = useCallback(async (signal: AbortSignal) => {
    try {
      const rows = await api.botMemoryTurns(botId);
      if (!signal.aborted) setState({ botId, turns: new Map(rows.map((row) => [memoryTurnKey(row.sessionId, row.turnStartedAt), row])) });
      return true;
    } catch {
      return false;
    }
  }, [botId]);
  const catchUp = useCatchUp(refetch, botId);
  useEffect(() => { void catchUp.run(); }, [catchUp]);
  const connected = useServerEvents(useCallback((event: ServerEvent) => {
    if (event.type === "bot.memory" && event.botId === botId) void catchUp.run();
  }, [botId, catchUp]));
  useCatchUpLink(catchUp, connected);
  return state?.botId === botId ? state.turns : EMPTY;
}

const EMPTY: ReadonlyMap<string, BotMemoryTurnSummary> = new Map();
