import type { RefObject } from "react";
import type { RetroStatus } from "@navi/shared/retro";
import { ArrowsInLineVertical, ArrowsOutLineVertical, CalendarDots, MagnifyingGlass, WarningCircle } from "@phosphor-icons/react";
import { HoverTip, useHoverTip } from "../components/HoverTip.tsx";
import { RetroProjectPicker } from "./RetroProjectPicker.tsx";

export type RetroViewKind = "events" | "decisions";

// 顶上一行：速览、事 | 决策、看哪些项目、搜索、全部展开 / 折叠，最右边是整理进度（没在整理就什么都没有）。
export function RetroToolbar({
  view, onView, glance, onGlance, query, onQuery, searchRef, count, allOpen, onFoldAll, status, onSettings, picker,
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
        <RetroStatusHint status={status} onSettings={onSettings} />
      </div>
    </header>
  );
}

// 整理进度：有回合还没整理就写一句「正在整理 N 个回合」，整理完自己消失，不占一行。最近一次整理
// 失败了（执行器起不来、输出不合格）且眼下没在整理，就留一颗提示，点进去换整理用的执行器。
function RetroStatusHint({ status, onSettings }: { status: RetroStatus | null; onSettings: () => void }) {
  const tip = useHoverTip();
  if (!status) return null;
  const busy = Math.max(status.pending, status.working);
  if (busy > 0 || status.backlog > 0) {
    return (
      <>
        <span className="retro-progress" role="status" {...tip.anchorProps}>
          <i aria-hidden="true" />
          {busy > 0 ? `正在整理 ${busy} 个回合` : `正在补历史 · 还剩 ${status.backlog} 个回合`}
        </span>
        <HoverTip at={tip.at}>
          {busy > 0 && status.backlog > 0 ? `整理完这些，再接着补历史（还剩 ${status.backlog} 个回合）` : "整理在后台做，可以先看已经整理好的"}
        </HoverTip>
      </>
    );
  }
  if (!status.lastError) return null;
  return (
    <>
      <button type="button" className="retro-tool is-icon retro-failed" aria-label={`上次整理没成：${status.lastError}`} {...tip.anchorProps} onClick={() => { tip.hide(); onSettings(); }}>
        <WarningCircle size={15} aria-hidden="true" />
      </button>
      <HoverTip at={tip.at}>上次整理没成：{status.lastError}。点这里换整理用的执行器</HoverTip>
    </>
  );
}
