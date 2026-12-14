import { useCallback, useEffect, useState } from "react";
import type { ServerEvent } from "@navi/shared";
import type { BotView } from "@navi/shared/bot";
import { api } from "../lib/api.ts";
import { useServerEvents } from "../lib/events.ts";
import { useCatchUp, useCatchUpLink } from "../lib/useCatchUp.ts";

// 我名下的 Bot。Bot 自己的增删改没有事件（只有主人一个人改，改的地方都在本页），本页改完用 upsert / remove 落账；
// 对话那条任务的状态（窄栏的「在干活」）跟 SSE 走 —— 任务列表不收它（lib/useTasks.ts），只能在这里接。
export function useBots() {
  const [bots, setBots] = useState<BotView[]>([]);
  const [ready, setReady] = useState(false);

  const refetch = useCallback(async (signal?: AbortSignal): Promise<boolean> => {
    // ready 只在读成功后落：读失败时还当没读到，别据此把链接里选中的 Bot 当成「不存在」清掉。
    try {
      const rows = await api.bots(signal);
      setBots(rows);
      setReady(true);
      return true;
    } catch {
      return false;
    }
  }, []);
  const catchUp = useCatchUp(refetch);
  useEffect(() => { void refetch(); }, [refetch]);

  const connected = useServerEvents(useCallback((event: ServerEvent) => {
    if (event.type === "task.status") {
      setBots((current) => current.some((bot) => bot.taskId === event.taskId)
        ? current.map((bot) => bot.taskId === event.taskId ? { ...bot, conversationStatus: event.status } : bot)
        : current);
    } else if ((event.type === "task.created" || event.type === "task.updated") && event.task.botId) {
      const { id, status } = event.task;
      setBots((current) => current.map((bot) => bot.taskId === id ? { ...bot, conversationStatus: status } : bot));
    }
  }, []));
  useCatchUpLink(catchUp, connected);

  const upsert = useCallback((bot: BotView) => setBots((current) =>
    current.some((item) => item.id === bot.id) ? current.map((item) => item.id === bot.id ? bot : item) : [...current, bot]), []);
  const remove = useCallback((botId: string) => setBots((current) => current.filter((bot) => bot.id !== botId)), []);

  return { bots, ready, upsert, remove, refetch };
}
