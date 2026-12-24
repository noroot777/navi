import { useEffect, useRef, useState } from "react";
import type { BotHistoryHit, BotView } from "@navi/shared/bot";
import { X } from "@phosphor-icons/react";
import { api } from "../lib/api.ts";
import type { Notify } from "../lib/notify.ts";
import type { TaskMonitorsState } from "../monitors/useTaskMonitors.ts";
import { formatInstant } from "../task-detail/utils.ts";
import { BotMemoryPanel } from "./BotMemoryPanel.tsx";
import { BotMonitorPanel, type MonitorSpot } from "./BotMonitorPanel.tsx";
import { BotSchedulePanel } from "./BotSchedulePanel.tsx";
import type { BotPanelKind } from "./BotSidebarPanel.tsx";
import type { ConversationSpot } from "./conversationJump.ts";

// 对话旁边那一栏：侧栏工具条上的搜索对话 / 记忆 / 定时点开在这里（docs/bots.md §3、§5），
// 哨兵从对话里那一行点进来；对话照旧在左边看得见。

const TITLES: Record<BotPanelKind, string> = { search: "搜索对话", memory: "记忆", schedules: "定时", monitors: "哨兵" };

export function BotSidePanel({ bot, panel, monitors, monitorSpot, onClose, onJump, notify }: {
  bot: BotView;
  panel: BotPanelKind;
  monitors: TaskMonitorsState;
  monitorSpot: MonitorSpot | null;
  onClose: () => void;
  onJump: (spot: ConversationSpot) => void;
  notify: Notify;
}) {
  const [count, setCount] = useState<string | null>(null);
  useEffect(() => setCount(null), [panel, bot.id]);
  return (
    <aside className="bot-side" aria-label={TITLES[panel]}>
      <header className="bot-side-head">
        <b>{TITLES[panel]}</b>
        {count && <span className="bot-side-count">{count}</span>}
        <button type="button" className="bot-icon-button" aria-label="关闭" onClick={onClose}><X size={14} /></button>
      </header>
      {panel === "memory" && <BotMemoryPanel key={bot.id} bot={bot} onCount={setCount} onJump={onJump} notify={notify} />}
      {panel === "schedules" && <BotSchedulePanel key={bot.id} bot={bot} notify={notify} />}
      {panel === "monitors" && <BotMonitorPanel key={bot.id} monitors={monitors} spot={monitorSpot} />}
      {panel === "search" && <BotSearch key={bot.id} bot={bot} onJump={onJump} />}
    </aside>
  );
}

const SPEAKER: Record<BotHistoryHit["speaker"], string> = { user: "你", bot: "", system: "系统" };

function BotSearch({ bot, onJump }: { bot: BotView; onJump: (spot: ConversationSpot) => void }) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<BotHistoryHit[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef<AbortController | null>(null);
  useEffect(() => {
    const text = query.trim();
    inFlight.current?.abort();
    if (!text) { setHits(null); setError(null); return; }
    const controller = new AbortController();
    inFlight.current = controller;
    const timer = window.setTimeout(() => {
      api.searchBotHistory(bot.id, text, controller.signal)
        .then((rows) => { setHits(rows); setError(null); })
        .catch((reason: unknown) => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason)); });
    }, 250);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [bot.id, query]);
  return (
    <div className="bot-side-body">
      <input className="bot-side-input" autoFocus value={query} placeholder="搜完整聊天记录" aria-label="搜索对话"
        onChange={(event) => setQuery(event.target.value)} />
      {error && <p className="bot-side-error">{error}</p>}
      {hits && !hits.length && <p className="bot-side-empty">没有找到</p>}
      <ul className="bot-side-list">
        {hits?.map((hit, index) => (
          <li key={`${hit.at}:${index}`}>
            <button type="button" className="bot-search-hit" disabled={!hit.record} onClick={() => { if (hit.record) onJump(hit.record); }}>
              <span className="bot-search-meta">
                {(SPEAKER[hit.speaker] || bot.name)}{hit.at ? ` · ${formatInstant(hit.at)}` : ""}
                {!hit.inContext && <span className="bot-search-folded">已不在上下文里</span>}
              </span>
              <span className="bot-search-snippet">{hit.snippet}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
