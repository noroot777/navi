import { useEffect, useRef, useState } from "react";
import type { BotView } from "@navi/shared/bot";
import {
  BOT_MEMORY_TEXT_MAX, memoryTextLength, memoryTextProblem,
  type BotMemoryBook, type BotMemoryChangeView, type BotMemorySource, type BotMemoryView,
} from "@navi/shared/bot-memory";
import { ArrowBendUpLeft, ClockCounterClockwise, PencilSimple, Trash } from "@phosphor-icons/react";
import { api } from "../lib/api.ts";
import type { Notify } from "../lib/notify.ts";
import { formatInstant } from "../task-detail/utils.ts";
import type { ConversationSpot } from "./conversationJump.ts";
import { useBotSnapshot } from "./useBotSnapshot.ts";

// 记忆面板（docs/bots.md §3）：按最近改动排，「N/40」写在面板头上；每条能改、能删、能点回让它记下的那句话；
// 手动加一条在最上面；历史里每一次改动都能撤销，往前翻得到最早的那一次。本子和历史都走 useBotSnapshot：Bot 自己记了、
// Navi 整理了、另一页改了（bot.memory），断线回来，都重读；晚回来的旧读取盖不掉刚存好的那一份。

const ACTOR: Record<BotMemoryChangeView["actor"], string> = { bot: "Bot", user: "你", tidy: "整理" };
const OP: Record<BotMemoryChangeView["op"], string> = { add: "记下", edit: "改写", delete: "删除", merge: "合并", undo: "撤销" };
/** 历史一页几条；往前翻按上一页最后那条的 id 接着要（服务端 memoryHistory 的 before）。 */
const HISTORY_PAGE = 100;

const spotOf = (source: BotMemorySource): ConversationSpot => ({ sessionId: source.sessionId, seq: source.seq, turnStartedAt: source.turnStartedAt });
const memoryEvent = (botId: string) => (event: { type: string; botId?: string }) => event.type === "bot.memory" && event.botId === botId ? "reread" as const : null;

export function BotMemoryPanel({ bot, onCount, onJump, notify }: {
  bot: BotView;
  onCount: (count: string) => void;
  onJump: (spot: ConversationSpot) => void;
  notify: Notify;
}) {
  const book = useBotSnapshot<BotMemoryBook>(bot.id, () => api.botMemory(bot.id), memoryEvent(bot.id));
  const [history, setHistory] = useState<{ memoryId: string | null } | null>(null);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  // 同一时刻只许一笔写在路上：回车存了之后焦点一走（blur）又会存一次，拿着旧版本号撞出一个多余的冲突。
  const writing = useRef(false);
  useEffect(() => { if (book.value) onCount(`${book.value.count}/${book.value.limit}`); }, [book.value, onCount]);

  // 写完服务端回来的就是那一刻的整本：先摆上，再读一趟对齐。改删撞上别人刚改过（409）时原因照说。
  const write = async (run: () => Promise<{ book: BotMemoryBook }>, done?: string) => {
    if (writing.current) return false;
    writing.current = true;
    setBusy(true);
    try {
      book.commit((await run()).book);
      if (done) notify(done);
      return true;
    } catch (reason) {
      notify(reason instanceof Error ? reason.message : String(reason));
      void book.reread();
      return false;
    } finally {
      writing.current = false;
      setBusy(false);
    }
  };
  const add = async () => {
    const problem = memoryTextProblem(draft);
    if (problem) return notify(problem);
    if (await write(() => api.addBotMemory(bot.id, draft.trim()))) setDraft("");
  };
  const saveEdit = async (item: BotMemoryView) => {
    if (!editing || editing.id !== item.id || writing.current) return;
    if (editing.text.trim() === item.text) return setEditing(null);
    const problem = memoryTextProblem(editing.text);
    if (problem) return notify(problem);
    if (await write(() => api.editBotMemory(bot.id, item, editing.text.trim()))) setEditing(null);
  };

  if (history) {
    return <MemoryHistory key={history.memoryId ?? ""} bot={bot} memoryId={history.memoryId} busy={busy} onBack={() => setHistory(null)} onJump={onJump}
      onUndo={(change) => void write(() => api.undoBotMemoryChange(bot.id, change.id), "已撤销")} />;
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
        {book.value?.items.map((item) => (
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
                onClick={() => onJump(spotOf(item.source!))}>{item.text}</button>
            ) : <span className="bot-memory-text">{item.text}</span>}
            {editing?.id !== item.id && (
              <span className="bot-memory-actions">
                <button type="button" className="bot-icon-button" aria-label="改" disabled={busy} onClick={() => setEditing({ id: item.id, text: item.text })}><PencilSimple size={13} /></button>
                <button type="button" className="bot-icon-button" aria-label="历史" onClick={() => setHistory({ memoryId: item.id })}><ClockCounterClockwise size={13} /></button>
                <button type="button" className="bot-icon-button" aria-label="删" disabled={busy}
                  onClick={() => void write(() => api.deleteBotMemory(bot.id, item), "已删除，可在历史里撤销")}><Trash size={13} /></button>
              </span>
            )}
          </li>
        ))}
      </ul>
      <button type="button" className="bot-side-foot" onClick={() => setHistory({ memoryId: null })}>
        <ClockCounterClockwise size={13} aria-hidden="true" />历史
      </button>
    </div>
  );
}

/**
 * 改动历史（全部，或某一条的）：最近的在前，一页 100 条，「更早的」接着往前翻。重读时把已经翻开的那几页一起重读 ——
 * 撤销会改到很早那一次的「还算不算数」，只重读第一页的话下面几页就停在旧样子。
 */
function MemoryHistory({ bot, memoryId, busy, onBack, onUndo, onJump }: {
  bot: BotView;
  memoryId: string | null;
  busy: boolean;
  onBack: () => void;
  onUndo: (change: BotMemoryChangeView) => void;
  onJump: (spot: ConversationSpot) => void;
}) {
  const [pages, setPages] = useState(1);
  const pagesRef = useRef(pages);
  pagesRef.current = pages;
  const history = useBotSnapshot(`${bot.id}:${memoryId ?? ""}`, async () => {
    const changes: BotMemoryChangeView[] = [];
    let before: string | null = null;
    for (let page = 0; page < pagesRef.current; page += 1) {
      const rows = await api.botMemoryHistory(bot.id, { memoryId, before, limit: HISTORY_PAGE });
      changes.push(...rows);
      if (rows.length < HISTORY_PAGE) return { changes, more: false };
      before = rows.at(-1)!.id;
    }
    return { changes, more: true };
  }, memoryEvent(bot.id));
  useEffect(() => { if (pages > 1) void history.reread(); }, [pages]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="bot-side-body">
      <button type="button" className="bot-side-back" onClick={onBack}>
        <ArrowBendUpLeft size={13} aria-hidden="true" />{memoryId ? "这一条的历史" : "全部历史"}
      </button>
      {history.value && !history.value.changes.length && <p className="bot-side-empty">还没有改动</p>}
      <ul className="bot-side-list">
        {history.value?.changes.map((change) => (
          <li key={change.id} className={`bot-memory-change${change.effective ? "" : " is-undone"}`}>
            <span className="bot-memory-change-head">
              {ACTOR[change.actor]}{OP[change.op]} · {formatInstant(change.at)}
              {change.effective && <button type="button" className="bot-text-button" disabled={busy} onClick={() => onUndo(change)}>撤销</button>}
            </span>
            {change.entries.map((entry) => (
              <span key={entry.memoryId} className="bot-memory-diff">
                {entry.before && <del>{entry.before.text}</del>}
                {entry.after && entry.after.status === "active" && <ins>{entry.after.text}</ins>}
              </span>
            ))}
            {change.reason && <span className="bot-memory-reason">{change.reason}</span>}
            {change.source && <button type="button" className="bot-text-button" onClick={() => onJump(spotOf(change.source!))}>回到那句话</button>}
          </li>
        ))}
      </ul>
      {history.value?.more && <button type="button" className="bot-side-foot" onClick={() => setPages((count) => count + 1)}>更早的</button>}
    </div>
  );
}
