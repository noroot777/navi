import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { BotView } from "@navi/shared/bot";
import { coversRead, type TaskReads } from "@navi/shared/task-reads";
import { getTaskReads, subscribeTaskReads, updateTaskReads } from "../lib/taskReadSync.ts";
import { botReadMark, unreadBotIds } from "./botUnread.ts";

const EMPTY_READS: TaskReads = {};

/** viewingBotId = 此刻主区摆着哪个 Bot 的对话页（开着它派的任务、工作回顾时不算在看对话）。 */
export function useBotUnread(bots: BotView[], viewingBotId: string | null): Set<string> {
  const reads = useSyncExternalStore(subscribeTaskReads, getTaskReads, () => EMPTY_READS);
  const viewing = viewingBotId ? bots.find((bot) => bot.id === viewingBotId) ?? null : null;
  const viewingMark = viewing ? botReadMark(viewing) : null;
  const viewingTaskId = viewing?.taskId ?? null;
  const viewingRound = viewingMark?.round ?? null;
  const viewingEvent = viewingMark?.event ?? null;

  // 看着对话时它每说完一轮都当场记下。
  useEffect(() => {
    if (!viewingTaskId || viewingRound === null || viewingEvent === null) return;
    const mark = { event: viewingEvent, round: viewingRound };
    updateTaskReads((current) => coversRead(current[viewingTaskId], mark) ? current : { ...current, [viewingTaskId]: mark });
  }, [viewingEvent, viewingRound, viewingTaskId]);

  return useMemo(() => unreadBotIds(bots, reads, viewingBotId), [bots, reads, viewingBotId]);
}
