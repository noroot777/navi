import type { RefObject } from "react";
import { RETRO_QUERY_MAX, type RetroStatus } from "@navi/shared/retro";
import { ArrowsInLineVertical, ArrowsOutLineVertical, CalendarDots, MagnifyingGlass, WarningCircle } from "@phosphor-icons/react";
import { HoverTip, useHoverTip } from "../components/HoverTip.tsx";
import { RetroProjectPicker } from "./RetroProjectPicker.tsx";

export type RetroViewKind = "events" | "decisions";

// 顶上一行：速览、事 | 决策、看哪些项目、搜索、全部展开 / 折叠，最右边是整理进度（没事就什么都没有）。
export function RetroToolbar({
  view, onView, glance, onGlance, query, onQuery, searchRef, count, allOpen, onFoldAll, status, statusError, stale, fetching, onSettings, picker,
}: {
  view: RetroViewKind;
  onView: (view: RetroViewKind) => void;
  glance: boolean;
  onGlance: () => void;
  query: string;
  onQuery: (query: string) => void;
  searchRef: RefObject<HTMLInputElement | null>;
  /** 搜索时命中几条；不搜时 null。 */
  count: number | null;
  allOpen: boolean;
  onFoldAll: () => void;
  status: RetroStatus | null;
  /** 整理进度最近一次没读到的原因（一次都没读到过时 status 是 null，要靠它说出来）。 */
  statusError: string | null;
  /** 读到过、但最近一次重读（或重搜）失败了：说的是哪一样、为什么；没失败是 null。 */
  stale: string | null;
  /** 正从服务端取回要跳去的那件事（它的标题）；没在取是 null。 */
  fetching: string | null;
  onSettings: () => void;
  picker: Parameters<typeof RetroProjectPicker>[0];
}) {
  const glanceTip = useHoverTip();
  const foldTip = useHoverTip();
  return (
    <header className="retro-bar">
      <div className="retro-bar-in">
        <button type="button" className={`retro-tool${glance ? " is-on" : ""}`} aria-pressed={glance} {...glanceTip.anchorProps} onClick={() => { glanceTip.hide(); onGlance(); }}>
          <CalendarDots size={14} aria-hidden="true" />速览
        </button>
        <HoverTip at={glanceTip.at}>按日期速览 <kbd>D</kbd></HoverTip>
        <div className="retro-seg" role="tablist" aria-label="看事还是看决策">
          {(["events", "decisions"] as const).map((kind) => (
            <button key={kind} type="button" role="tab" aria-selected={view === kind} className={view === kind ? "is-on" : ""} onClick={() => onView(kind)}>
              {kind === "events" ? "事" : "决策"}
            </button>
          ))}
        </div>
        <RetroProjectPicker {...picker} />
        <label className="retro-search">
          <MagnifyingGlass size={14} aria-hidden="true" />
          <input
            ref={searchRef}
            type="search"
            value={query}
            placeholder={view === "decisions" ? "找定过的事" : "找做过的事"}
            aria-label={view === "decisions" ? "搜索决策" : "搜索做过的事"}
            maxLength={RETRO_QUERY_MAX}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => onQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              onQuery("");
              event.currentTarget.blur();
            }}
          />
          {count !== null && <span className="retro-count">{count} {view === "decisions" ? "条决策" : "件事"}</span>}
          {!query && <kbd>/</kbd>}
        </label>
        {view === "events" && (
          <>
            <button type="button" className="retro-tool" {...foldTip.anchorProps} onClick={() => { foldTip.hide(); onFoldAll(); }}>
              {allOpen ? <ArrowsInLineVertical size={14} aria-hidden="true" /> : <ArrowsOutLineVertical size={14} aria-hidden="true" />}
              {allOpen ? "全部折叠" : "全部展开"}
            </button>
            <HoverTip at={foldTip.at}>{allOpen ? "全部折叠" : "全部展开"} <kbd>E</kbd></HoverTip>
          </>
        )}
        {fetching && <Hint tone="busy" label="正在取出处" tip={`正在取「${fetching}」，取到就跳过去`} />}
        <RetroStatusHint status={status} statusError={statusError} stale={stale} onSettings={onSettings} />
      </div>
    </header>
  );
}

// 整理进度，挤在这一行最右边、不占行，没事就什么都没有。四种情形各说各的，不拿一个顶替另一个：
//   正在整理（working > 0）    会跳的点 +「正在整理 N 个回合」，N 只数正在整理的那一批，排着的另说；
//   上次没成（lastError）      「整理没成」+ 原因，点进去换整理用的执行器 —— 排着的回合再多也不能把它盖住，
//                              失败时那些回合恰恰还排着；
//   排着没开始（pending）       不跳：「N 个回合等着整理」（等任务空闲、或者失败后在退避）；
//   历史没补完（backlog）       不跳：「历史还剩 N 个回合」。
// 另外，页面上的内容最近一次没刷新上（之前读到过），也在这里说一声：眼下看的是旧的。
// 整理进度一次都没读到过（status 是 null）而读取失败了，也要说：不然看着像「没在整理、也没出错」。
function RetroStatusHint({ status, statusError, stale, onSettings }: {
  status: RetroStatus | null;
  statusError: string | null;
  stale: string | null;
  onSettings: () => void;
}) {
  return (
    <>
      {stale && <Hint tone="warn" label="没刷新上" tip={`${stale}。眼下是上次读到的，会自己再试`} />}
      {status
        ? <StatusHint status={status} onSettings={onSettings} />
        : statusError && <Hint tone="warn" label="进度没读到" tip={`整理进度读取失败：${statusError}。会自己再试`} />}
    </>
  );
}

function StatusHint({ status, onSettings }: { status: RetroStatus; onSettings: () => void }) {
  // pending 含正在整理的那一批（服务端口径），排着没开始的是差额。
  const queued = Math.max(status.pending - status.working, 0);
  const more = [
    queued > 0 ? `之后还有 ${queued} 个回合` : "",
    status.backlog > 0 ? `历史还剩 ${status.backlog} 个回合` : "",
  ].filter(Boolean).join("，");
  if (status.working > 0) {
    return <Hint tone="busy" label={`正在整理 ${status.working} 个回合`} tip={more ? `${more}。整理在后台做，可以先看已经整理好的` : "整理在后台做，可以先看已经整理好的"} />;
  }
  if (status.lastError) {
    const queued = [status.pending > 0 ? `${status.pending} 个回合等着重试` : "", status.backlog > 0 ? `历史还剩 ${status.backlog} 个回合` : ""].filter(Boolean).join("，");
    return <Hint tone="warn" label="整理没成" tip={`上次整理没成：${status.lastError}${queued ? `（${queued}）` : ""}。点这里换整理用的执行器`} onClick={onSettings} />;
  }
  if (status.pending > 0) return <Hint label={`${status.pending} 个回合等着整理`} tip={status.backlog > 0 ? `任务空闲一会儿就整理；历史还剩 ${status.backlog} 个回合` : "任务空闲一会儿就整理"} />;
  if (status.backlog > 0) return <Hint label={`历史还剩 ${status.backlog} 个回合`} tip="以前的回合在后台慢慢补，补完就没有这一句" />;
  return null;
}

function Hint({ tone, label, tip: text, onClick }: { tone?: "busy" | "warn"; label: string; tip: string; onClick?: () => void }) {
  const tip = useHoverTip();
  const body = (
    <>
      {tone === "busy" && <i aria-hidden="true" />}
      {tone === "warn" && <WarningCircle size={14} aria-hidden="true" />}
      {label}
    </>
  );
  return (
    <>
      {onClick
        ? <button type="button" className={`retro-progress is-${tone}`} aria-label={`${label}：${text}`} {...tip.anchorProps} onClick={() => { tip.hide(); onClick(); }}>{body}</button>
        : <span className={`retro-progress${tone ? ` is-${tone}` : ""}`} role="status" aria-label={`${label}：${text}`} tabIndex={0} {...tip.anchorProps}>{body}</span>}
      <HoverTip at={tip.at}>{text}</HoverTip>
    </>
  );
}
