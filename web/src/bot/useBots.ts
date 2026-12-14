import { useCallback, useEffect, useRef, useState } from "react";
import type { ServerEvent } from "@navi/shared";
import type { BotView } from "@navi/shared/bot";
import { api } from "../lib/api.ts";
import { useServerEvents } from "../lib/events.ts";
import { useCatchUp, useCatchUpLink } from "../lib/useCatchUp.ts";
import { createBotLedger, dropBot, mergeBotSnapshot, touchBot } from "./botSnapshot.ts";

// 我名下的 Bot。列表跟着三样走：
//  · `bots.changed`（别的页面建 / 改 / 删了 Bot）→ 重拉；
//  · 对话那条任务的状态（窄栏的「在干活」）→ 就地改，任务列表不收这条任务（lib/useTasks.ts），只能在这里接；
//  · 本页的写入（upsert / remove）→ 就地改。
// 所有读取（首读、重连、事件触发的重拉）都走同一个追平实例；快照怎么跟后两样并（不许旧快照回滚新状态）见 botSnapshot.ts。
export function useBots() {
  const [bots, setBots] = useState<BotView[]>([]);
  const [ready, setReady] = useState(false);
  const ledger = useRef(createBotLedger());

  const refetch = useCallback(async (signal: AbortSignal): Promise<boolean> => {
    const startedAt = ledger.current.seq;
    try {
      const rows = await api.bots(signal);
      if (signal.aborted) return false;
      setBots((current) => mergeBotSnapshot(current, rows, startedAt, ledger.current));
      // ready 只在读成功后落：读失败时还当没读到（追平会接着重试），别据此把链接里选中的 Bot 当成「不存在」清掉。
      setReady(true);
      return true;
    } catch {
      return false;
    }
  }, []);
  const catchUp = useCatchUp(refetch);
  useEffect(() => { void catchUp.run(); }, [catchUp]);

  const setConversationStatus = useCallback((matches: (bot: BotView) => boolean, status: BotView["conversationStatus"]) => {
    setBots((current) => {
      const bot = current.find(matches);
      if (!bot) return current;
      touchBot(ledger.current, bot.id);
      return current.map((item) => item.id === bot.id ? { ...item, conversationStatus: status } : item);
    });
  }, []);

  const connected = useServerEvents(useCallback((event: ServerEvent) => {
    if (event.type === "bots.changed") void catchUp.run();
    else if (event.type === "task.status") setConversationStatus((bot) => bot.taskId === event.taskId, event.status);
    else if ((event.type === "task.created" || event.type === "task.updated") && event.task.botId) {
      const { botId, status } = event.task;
      setConversationStatus((bot) => bot.id === botId, status);
    }
  }, [catchUp, setConversationStatus]));
  useCatchUpLink(catchUp, connected);

  const upsert = useCallback((bot: BotView) => {
    touchBot(ledger.current, bot.id);
    setBots((current) => current.some((item) => item.id === bot.id) ? current.map((item) => item.id === bot.id ? bot : item) : [...current, bot]);
  }, []);
  const remove = useCallback((botId: string) => {
    dropBot(ledger.current, botId);
    setBots((current) => current.filter((bot) => bot.id !== botId));
  }, []);

  return { bots, ready, upsert, remove };
}
