import { useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import type { BotView } from "@navi/shared/bot";
import { coversRead, type TaskReads } from "@navi/shared/task-reads";
import { getTaskReads, subscribeTaskReads, updateTaskReads } from "../lib/taskReadSync.ts";
import { TaskContentShown, usePageForeground } from "../lib/taskViewing.ts";
import { seenThroughMark, unreadBotIds } from "./botUnread.ts";

const EMPTY_READS: TaskReads = {};

/** 说完了还没被看过的那几个 Bot（判据见 botUnread.ts）。 */
export function useBotUnread(bots: BotView[]): Set<string> {
  const reads = useSyncExternalStore(subscribeTaskReads, getTaskReads, () => EMPTY_READS);
  return useMemo(() => unreadBotIds(bots, reads), [bots, reads]);
}

/**
 * 对话页把正文摆在人眼前时，记下「看到了第几轮」。记的是正文自己摆到的那一轮（`shownThrough`，useConversation 的
 * 水位：整份读下来的那一版正文里最后收口的回合），不是 Bot 列表说的最新一轮 —— 两份数据各自到，列表先到、正文还停在
 * 旧版（新正文没读完、读失败、断线没追上）时，记下的仍是旧的那一轮，盖不住新回复，点照亮。
 * 摆没摆出来由布局给（窄屏切回列表时内容收起，TaskContentShown），页面得在前台（可见且有焦点）。
 */
export function useMarkBotRead(taskId: string, shownThrough: string | null): void {
  const shown = useContext(TaskContentShown);
  const front = usePageForeground();
  const mark = seenThroughMark(shownThrough);
  const event = mark?.event ?? null;
  const round = mark?.round ?? null;
  const seeing = shown && front;
  useEffect(() => {
    if (!seeing || event === null || round === null) return;
    const entry = { event, round };
    updateTaskReads((current) => coversRead(current[taskId], entry) ? current : { ...current, [taskId]: entry });
  }, [event, round, seeing, taskId]);
}
