import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ServerEvent } from "@navi/shared";
import type { BotView } from "@navi/shared/bot";
import { api } from "../lib/api.ts";
import { useServerEvents } from "../lib/events.ts";
import { useCatchUp, useCatchUpLink } from "../lib/useCatchUp.ts";
import {
  applySnapshot, createBotLedger, noteConversationStatus, noteEntityChange, snapshotIsCurrent, upsertRow, withConversationStatus,
  type BotRow,
} from "./botSnapshot.ts";

// 我名下的 Bot：资料与存在跟 GET /bots 和本页写入走，对话状态（窄栏的「在干活」）跟对话任务的事件走 ——
// 任务列表不收那条任务（lib/useTasks.ts），只能在这里接。两样怎么各认各的来源见 botSnapshot.ts。
// 所有读取（首读、重连、`bots.changed`、本页写入之后）都走同一个追平实例。
export function useBots() {
  const [rows, setRows] = useState<BotRow[]>([]);
  const [ready, setReady] = useState(false);
  // 状态事件记在 ledger 里；只有落在已入列的 Bot 上时才需要重画，这个数就是为此。
  const [statusVersion, setStatusVersion] = useState(0);
  const ledger = useRef(createBotLedger());
  const knownTasks = useRef(new Set<string>());
  // 后台创建可以活过弹窗，但不能活过工作区。断线时 cancel 后可以重连，卸载后则不再发起读取。
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const snapshot = useRef<BotView[]>([]);
  useEffect(() => { knownTasks.current = new Set(rows.map((row) => row.bot.taskId)); }, [rows]);

  const refetch = useCallback(async (signal: AbortSignal): Promise<boolean> => {
    const startedAt = ledger.current.seq;
    try {
      const fetched = await api.bots(signal);
      if (signal.aborted || !active.current) return false;
      // 出门之后 Bot 本身变过：这份不算数，也不算失败 —— 那一下已经让追平记了欠账，下一趟紧跟着出门。
      if (!snapshotIsCurrent(ledger.current, startedAt)) return true;
      const next = applySnapshot(ledger.current, fetched, startedAt);
      snapshot.current = fetched;
      knownTasks.current = new Set(next.map((row) => row.bot.taskId));
      setRows(next);
      // ready 只在读成功后落：读失败时还当没读到（追平会接着重试），别据此把链接里选中的 Bot 当成「不存在」清掉。
      setReady(true);
      return true;
    } catch {
      return false;
    }
  }, []);
  const catchUp = useCatchUp(refetch);
  useEffect(() => { void catchUp.run(); }, [catchUp]);
  const refresh = useCallback(async () => {
    if (!active.current) return;
    await catchUp.runNow();
    // runNow 兑现时，React 可能还没提交 setRows。只从已通过版本校验的快照核对。
    if (active.current) return snapshot.current;
  }, [catchUp]);

  const noteStatus = useCallback((taskId: string, status: BotView["conversationStatus"]) => {
    noteConversationStatus(ledger.current, taskId, status);
    if (knownTasks.current.has(taskId)) setStatusVersion((value) => value + 1);
  }, []);

  const connected = useServerEvents(useCallback((event: ServerEvent) => {
    if (event.type === "bots.changed") {
      noteEntityChange(ledger.current);
      void catchUp.run();
    } else if (event.type === "task.status") {
      // 不知道它是不是 Bot 的对话（事件不带 botId）：照记，入列时用得上；不是的话下一份快照就清掉。
      noteStatus(event.taskId, event.status);
    } else if ((event.type === "task.created" || event.type === "task.updated") && event.task.botId) {
      noteStatus(event.task.id, event.task.status);
      if (!knownTasks.current.has(event.task.id)) void catchUp.run();
    }
  }, [catchUp, noteStatus]));
  useCatchUpLink(catchUp, connected);

  // 本页写入：返回值本身就是服务端那一刻的资料，先摆上；同时作废在途的旧快照、再读一趟对齐。
  const upsert = useCallback((bot: BotView) => {
    if (!active.current) return;
    const asOf = noteEntityChange(ledger.current);
    knownTasks.current.add(bot.taskId);
    setRows((current) => upsertRow(current, bot, asOf));
    void catchUp.run();
  }, [catchUp]);
  const remove = useCallback((botId: string) => {
    if (!active.current) return;
    snapshot.current = snapshot.current.filter((bot) => bot.id !== botId);
    noteEntityChange(ledger.current);
    setRows((current) => current.filter((row) => row.bot.id !== botId));
    void catchUp.run();
  }, [catchUp]);

  // statusVersion 只是让状态事件落到已入列的 Bot 上时重算一次。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const bots = useMemo(() => withConversationStatus(rows, ledger.current), [rows, statusVersion]);
  return { bots, ready, upsert, remove, creation: { active, refresh, bots } };
}
