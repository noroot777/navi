import { Fragment, useEffect, useRef } from "react";
import { X } from "@phosphor-icons/react";
import { Hl } from "./RetroBits.tsx";
import { eventAnchor, monthDay, weekday } from "./retroModel.ts";

/** 速览里的一行：跳到哪、属于哪件事（跨天的事折着时，它每天那几行都算它）、标题、那天那一句、圆点。 */
export type GlanceEntry = {
  id: string;
  anchor: string;
  /** 事那一行：属于哪件事、哪一天（跳过去之前先把那件事展开）。决策那一行是 null。 */
  eventKey: string | null;
  day: string;
  title: string;
  sub: string;
  /** 圆点的颜色档：事按状态，决策按谁定的。 */
  tone: string;
};

// 按日期速览：从左边拉出来，一天一组。看事时列那天动过的事和那天走到了哪一句（同一件事出现在
// 它动过的每一天），看决策时列那天定下的决策。开着时跟着时间线滚动，亮出正看着的那一条。
export function RetroGlance({ open, unit, groups, active, terms, onJump, onClose }: {
  open: boolean;
  unit: string;
  groups: { day: string; values: GlanceEntry[] }[];
  active: string | null;
  terms: string[];
  onJump: (entry: GlanceEntry) => void;
  onClose: () => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const isOn = (entry: GlanceEntry) => entry.anchor === active || (!!entry.eventKey && active === eventAnchor(entry.eventKey));
  useEffect(() => {
    if (open) list.current?.querySelector(".is-on")?.scrollIntoView({ block: "nearest" });
  }, [active, open]);
  return (
    <aside className="retro-glance" aria-label="按日期速览" inert={!open}>
      <div className="retro-glance-head">
        <b>按日期速览</b>
        <button type="button" className="retro-tool is-icon" aria-label="收起速览" onClick={onClose}>
          <X size={14} aria-hidden="true" />
        </button>
      </div>
      <div className="retro-glance-list" ref={list}>
        {groups.length === 0 && <div className="retro-none">没有</div>}
        {groups.map((group) => (
          <Fragment key={group.day}>
            <div className="retro-gday"><b>{monthDay(group.day)} {weekday(group.day)}</b><span>{group.values.length} {unit}</span></div>
            <ul className="retro-gev">
              {group.values.map((entry) => (
                <li key={entry.id}>
                  <button type="button" className={isOn(entry) ? "is-on" : ""} onClick={() => onJump(entry)}>
                    <span className="retro-gev-t"><i className={`retro-sw is-${entry.tone}`} /><span><Hl text={entry.title} terms={terms} /></span></span>
                    {entry.sub && <span className="retro-gev-g"><Hl text={entry.sub} terms={terms} /></span>}
                  </button>
                </li>
              ))}
            </ul>
          </Fragment>
        ))}
      </div>
    </aside>
  );
}
