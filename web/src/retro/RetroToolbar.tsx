import type { RefObject } from "react";
import { RETRO_QUERY_MAX, type RetroStatus } from "@navi/shared/retro";
import { ArrowsInLineVertical, ArrowsOutLineVertical, CalendarDots, MagnifyingGlass } from "@phosphor-icons/react";
import { HoverTip, useHoverTip } from "../components/HoverTip.tsx";
import { RetroProgress } from "./RetroProgress.tsx";
import { RetroProjectPicker } from "./RetroProjectPicker.tsx";

export type RetroViewKind = "events" | "decisions";

// 顶上一行：速览、事 | 决策、看哪些项目、搜索、全部展开 / 折叠，最右边是整理进度（RetroProgress.tsx，点开切整理档位）。
export function RetroToolbar({
  view, onView, glance, onGlance, query, onQuery, searchRef, count, allOpen, onFoldAll, status, statusError, stale, fetching, onSettings, notify, picker,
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
  notify: (message: string) => void;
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
        {fetching && <Fetching title={fetching} />}
        <RetroProgress status={status} statusError={statusError} stale={stale} onSettings={onSettings} notify={notify} />
      </div>
    </header>
  );
}

function Fetching({ title }: { title: string }) {
  const tip = useHoverTip();
  const text = `正在取「${title}」，取到就跳过去`;
  return (
    <>
      <span className="retro-progress is-busy" role="status" aria-label={`正在取出处：${text}`} tabIndex={0} {...tip.anchorProps}><i aria-hidden="true" />正在取出处</span>
      <HoverTip at={tip.at}>{text}</HoverTip>
    </>
  );
}
