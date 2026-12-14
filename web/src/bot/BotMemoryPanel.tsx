import { useCallback, useEffect, useState } from "react";
import type { ServerEvent } from "@navi/shared";
import type { BotView } from "@navi/shared/bot";
import {
  BOT_MEMORY_TEXT_MAX, memoryTextLength, memoryTextProblem,
  type BotMemoryBook, type BotMemoryChangeView, type BotMemoryView,
} from "@navi/shared/bot-memory";
import { ArrowBendUpLeft, ClockCounterClockwise, PencilSimple, Trash } from "@phosphor-icons/react";
import { api } from "../lib/api.ts";
import { useServerEvents } from "../lib/events.ts";
import type { Notify } from "../lib/notify.ts";
import { formatInstant } from "../task-detail/utils.ts";
import type { ConversationSpot } from "./conversationJump.ts";

// 记忆面板（docs/bots.md §3）：按最近改动排，「N/40」写在面板头上；每条能改、能删、能点回让它记下的那句话；
// 手动加一条在最上面；历史里每一次改动都能撤销。Bot 自己记了、Navi 整理了，面板跟着 bot.memory 事件重读。

const ACTOR: Record<BotMemoryChangeView["actor"], string> = { bot: "Bot", user: "你", tidy: "整理" };
const OP: Record<BotMemoryChangeView["op"], string> = { add: "记下", edit: "改写", delete: "删除", merge: "合并", undo: "撤销" };

export function BotMemoryPanel({ bot, onCount, onJump, notify }: {
  bot: BotView;
  onCount: (count: string) => void;
  onJump: (spot: ConversationSpot) => void;
  notify: Notify;
}) {
  const [book, setBook] = useState<BotMemoryBook | null>(null);
  const [history, setHistory] = useState<{ memoryId: string | null; changes: BotMemoryChangeView[] } | null>(null);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    try {
      const next = await api.botMemory(bot.id);
      setBook(next);
      return next;
    } catch (reason) {
      notify(reason instanceof Error ? reason.message : String(reason));
      return null;
    }
  }, [bot.id, notify]);
  const loadHistory = useCallback(async (memoryId: string | null) => {
    try {
      setHistory({ memoryId, changes: await api.botMemoryHistory(bot.id, { memoryId, limit: 100 }) });
    } catch (reason) {
      notify(reason instanceof Error ? reason.message : String(reason));
    }
  }, [bot.id, notify]);
  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => { if (book) onCount(`${book.count}/${book.limit}`); }, [book, onCount]);
  useServerEvents(useCallback((event: ServerEvent) => {
    if (event.type !== "bot.memory" || event.botId !== bot.id) return;
    void reload();
    if (history) void loadHistory(history.memoryId);
  }, [bot.id, history, loadHistory, reload]));

  // 写完服务端回来的就是最新整本；改删撞上别人刚改过（409）时原因照说，再读一遍。
  const write = async (run: () => Promise<{ book: BotMemoryBook }>, done?: string) => {
    setBusy(true);
    try {
      setBook((await run()).book);
      if (history) void loadHistory(history.memoryId);
      if (done) notify(done);
      return true;
    } catch (reason) {
      notify(reason instanceof Error ? reason.message : String(reason));
      void reload();
      return false;
    } finally {
      setBusy(false);
    }
  };
  const add = async () => {
    const problem = memoryTextProblem(draft);
    if (problem) return notify(problem);
    if (await write(() => api.addBotMemory(bot.id, draft.trim()))) setDraft("");
  };
  const saveEdit = async (item: BotMemoryView) => {
    if (!editing) return;
    if (editing.text.trim() === item.text) return setEditing(null);
    const problem = memoryTextProblem(editing.text);
    if (problem) return notify(problem);
    if (await write(() => api.editBotMemory(bot.id, item, editing.text.trim()))) setEditing(null);
  };

  if (history) {
    return (
      <div className="bot-side-body">
        <button type="button" className="bot-side-back" onClick={() => setHistory(null)}>
          <ArrowBendUpLeft size={13} aria-hidden="true" />{history.memoryId ? "这一条的历史" : "全部历史"}
        </button>
        <ul className="bot-side-list">
          {history.changes.map((change) => (
            <li key={change.id} className={`bot-memory-change${change.effective ? "" : " is-undone"}`}>
              <span className="bot-memory-change-head">
                {ACTOR[change.actor]}{OP[change.op]} · {formatInstant(change.at)}
                {change.effective && (
                  <button type="button" className="bot-text-button" disabled={busy}
                    onClick={() => void write(() => api.undoBotMemoryChange(bot.id, change.id), "已撤销")}>撤销</button>
                )}
              </span>
              {change.entries.map((entry) => (
                <span key={entry.memoryId} className="bot-memory-diff">
                  {entry.before && <del>{entry.before.text}</del>}
                  {entry.after && entry.after.status === "active" && <ins>{entry.after.text}</ins>}
                </span>
              ))}
              {change.reason && <span className="bot-memory-reason">{change.reason}</span>}
              {change.source && (
                <button type="button" className="bot-text-button" onClick={() => onJump({ sessionId: change.source!.sessionId, seq: change.source!.seq, at: change.source!.turnStartedAt })}>
                  回到那句话
                </button>
              )}
            </li>
          ))}
        </ul>
      </div>
    );
  }

  return (
    <div className="bot-side-body">
      <div className="bot-memory-add">
        <input className="bot-side-input" value={draft} placeholder="手动记一条" aria-label="手动记一条" disabled={busy}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); void add(); } }} />
        {draft && <span className={`bot-memory-length${memoryTextLength(draft.trim()) > BOT_MEMORY_TEXT_MAX ? " is-over" : ""}`}>
          {memoryTextLength(draft.trim())}/{BOT_MEMORY_TEXT_MAX}</span>}
      </div>
      <ul className="bot-side-list">
        {book?.items.map((item) => (
          <li key={item.id} className="bot-memory-item">
            {editing?.id === item.id ? (
              <input className="bot-side-input" autoFocus value={editing.text} disabled={busy} aria-label="改这一条"
                onChange={(event) => setEditing({ id: item.id, text: event.target.value })}
                onBlur={() => void saveEdit(item)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === "Enter") { event.preventDefault(); void saveEdit(item); }
                  if (event.key === "Escape") { event.stopPropagation(); setEditing(null); }
                }} />
            ) : item.source ? (
              <button type="button" className="bot-memory-text" aria-label={`${item.text}（回到让它记下的那句话）`}
                onClick={() => onJump({ sessionId: item.source!.sessionId, seq: item.source!.seq, at: item.source!.turnStartedAt })}>{item.text}</button>
            ) : <span className="bot-memory-text">{item.text}</span>}
            {editing?.id !== item.id && (
              <span className="bot-memory-actions">
                <button type="button" className="bot-icon-button" aria-label="改" disabled={busy} onClick={() => setEditing({ id: item.id, text: item.text })}><PencilSimple size={13} /></button>
                <button type="button" className="bot-icon-button" aria-label="历史" onClick={() => void loadHistory(item.id)}><ClockCounterClockwise size={13} /></button>
                <button type="button" className="bot-icon-button" aria-label="删" disabled={busy}
                  onClick={() => void write(() => api.deleteBotMemory(bot.id, item), "已删除，可在历史里撤销")}><Trash size={13} /></button>
              </span>
            )}
          </li>
        ))}
      </ul>
      <button type="button" className="bot-side-foot" onClick={() => void loadHistory(null)}>
        <ClockCounterClockwise size={13} aria-hidden="true" />历史
      </button>
    </div>
  );
}
