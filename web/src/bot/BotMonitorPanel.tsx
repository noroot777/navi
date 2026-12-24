import { useEffect, useMemo, useRef } from "react";
import { MonitorCard } from "../monitors/MonitorCard.tsx";
import type { TaskMonitorsState } from "../monitors/useTaskMonitors.ts";

// 这个 Bot 挂过的哨兵：任务页哨兵格里那几张卡（命令原文、输出、停掉），在盯的排前面。只有 Bot 自己挂，所以没有「手动起一个」。

/** 从哪一行点进来的。每点一次是一个新对象：同一个再点一次也重新定位。 */
export type MonitorSpot = { monitorId: string };

export function BotMonitorPanel({ monitors, spot }: { monitors: TaskMonitorsState; spot: MonitorSpot | null }) {
  const rows = useMemo(() => [
    ...monitors.monitors.filter((monitor) => monitor.status === "running"),
    ...monitors.monitors.filter((monitor) => monitor.status !== "running"),
  ], [monitors.monitors]);
  const cards = useRef(new Map<string, HTMLElement>());
  const placed = useRef<MonitorSpot | null>(null);
  useEffect(() => {
    const card = spot && placed.current !== spot ? cards.current.get(spot.monitorId) : null;
    if (!card) return;
    placed.current = spot;
    card.scrollIntoView({ block: "nearest" });
    card.focus({ preventScroll: true });
    card.classList.add("is-flash");
    window.setTimeout(() => card.classList.remove("is-flash"), 1600);
  }, [rows, spot]);
  return (
    <div className="bot-side-body">
      {monitors.error && <p className="bot-side-error" role="alert">{monitors.error}</p>}
      {monitors.listed && !rows.length && <p className="bot-side-empty">还没有哨兵</p>}
      <div className="insp-cards monitor-inspector__list">
        {rows.map((monitor) => (
          <MonitorCard key={monitor.id} monitor={monitor} stopping={monitors.stoppingIds.has(monitor.id)}
            onStop={(monitorId) => void monitors.stop(monitorId)}
            ref={(element) => { if (element) cards.current.set(monitor.id, element); else cards.current.delete(monitor.id); }} />
        ))}
      </div>
    </div>
  );
}
