import { useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import type { BotView } from "@navi/shared/bot";
import { coversRead, type TaskReads } from "@navi/shared/task-reads";
import { getTaskReads, subscribeTaskReads, updateTaskReads } from "../lib/taskReadSync.ts";
import { TaskContentShown, usePageForeground } from "../lib/taskViewing.ts";
import { botReadMark, unreadBotIds } from "./botUnread.ts";

const EMPTY_READS: TaskReads = {};

/** 说完了还没被看过的那几个 Bot（判据见 botUnread.ts）。 */
export function useBotUnread(bots: BotView[]): Set<string> {
  const reads = useSyncExternalStore(subscribeTaskReads, getTaskReads, () => EMPTY_READS);
  return useMemo(() => unreadBotIds(bots, reads), [bots, reads]);
}

/**
 * 对话页把这一版摆在人眼前时，记下「看过了它最新那一轮」。`loaded` 由对话页给：正文整份读下来了、没报错、实时那一路
 * 连着（断着时刚说完的那一轮可能还没进页面）。摆没摆出来由布局给（窄屏切回列表时内容收起，TaskContentShown），
 * 页面得在前台（可见且有焦点）。三样有一样不成立就不记，等它成立的那一刻补记。
 */
export function useMarkBotRead(bot: BotView, loaded: boolean): void {
  const shown = useContext(TaskContentShown);
  const front = usePageForeground();
  const mark = botReadMark(bot);
  const taskId = bot.taskId;
  const event = mark?.event ?? null;
  const round = mark?.round ?? null;
  const seeing = loaded && shown && front;
  useEffect(() => {
    if (!seeing || event === null || round === null) return;
    const entry = { event, round };
    updateTaskReads((current) => coversRead(current[taskId], entry) ? current : { ...current, [taskId]: entry });
  }, [event, round, seeing, taskId]);
}
