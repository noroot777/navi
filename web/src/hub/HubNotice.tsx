import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import { hubMachine } from "../lib/hubMachine.ts";
import { hubMachines, reloadHubMachines, subscribeHubMachines } from "./hubMachines.ts";
import { hubPresence, subscribeHubPresence } from "./hubPresence.ts";
import { hubOfflineLine, hubVersionGap, hubWayOut } from "./hubVersion.ts";
import { MachineMenu } from "./MachineMenu.tsx";
import { ANY_MACHINE_PAGE, HUB_ACCOUNT_PAGE, leaveTo, machineHome } from "./machineLeave.ts";
import { machineLabel } from "./machineNames.ts";
import { useMachineTitle } from "./useMachineTitle.ts";
import "./hub.css";

const GAP_TEXT = {
  localNewer: "这台 Hub 比你的 Navi 旧，账号相关功能可能不全，请管理员升级 Hub",
  localTooOld: "你的 Navi 太旧了，这台 Hub 只兼容最近 10 个版本：请升级 Navi",
} as const;

/**
 * 经 Hub 打开时页顶那一句（docs/hub.md 第 8 节、5.4、6.7）：看的这台不在线或被解绑、网址指不到哪一台 > 两边版本差太多，
 * 同一时刻只说一句。前一种后面跟着能去的地方；不在线那句连回来就自己消失；版本那句能关，关到这对版本变了为止（同一个页面里）。
 */
export function HubNotice() {
  const presence = useSyncExternalStore(subscribeHubPresence, hubPresence);
  const { machines, current } = useSyncExternalStore(subscribeHubMachines, hubMachines);
  const [dismissed, setDismissed] = useState<string | null>(null);
  useMachineTitle();
  if (!presence) return null;
  const shown = current && {
    label: machineLabel(current, machines ?? []),
    only: !machines?.some((machine) => machine.id !== current.id),
  };
  const offline = hubOfflineLine(presence, shown);
  if (offline) {
    return (
      <div className="hub-notice" role="status">
        <span>{offline}</span>
        <WayOut />
      </div>
    );
  }
  const gap = hubVersionGap(presence.hubVersion, presence.version);
  const pair = `${presence.hubVersion}/${presence.version}`;
  if (!gap || dismissed === pair) return null;
  return (
    <div className="hub-notice" role="status">
      {GAP_TEXT[gap]}
      <button type="button" className="hub-notice__close" onClick={() => setDismissed(pair)}>知道了</button>
    </div>
  );
}

/** 用不到这一台时能去的地方。 */
function WayOut() {
  const presence = useSyncExternalStore(subscribeHubPresence, hubPresence);
  const { machines } = useSyncExternalStore(subscribeHubMachines, hubMachines);
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const way = presence && hubWayOut(presence, machines, hubMachine);
  if (!way) return null;
  if (way.kind === "open") {
    const label = machineLabel(way.machine, machines ?? []);
    return <button type="button" onClick={() => leaveTo(machineHome(way.machine.id), label)}>打开「{label}」</button>;
  }
  if (way.kind === "bind") return <button type="button" onClick={() => leaveTo(HUB_ACCOUNT_PAGE, "我的账号")}>去绑一台</button>;
  if (way.kind === "any") return <button type="button" onClick={() => leaveTo(ANY_MACHINE_PAGE, "别的电脑")}>换一台</button>;
  return (
    <>
      <button
        ref={button}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          if (!open) reloadHubMachines();
          setOpen((value) => !value);
        }}
      >
        换一台
      </button>
      {open && <MachineMenu machines={machines ?? []} anchorRef={button} align="end" onClose={close} />}
    </>
  );
}
