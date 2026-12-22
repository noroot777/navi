import { useRef, type MouseEvent as ReactMouseEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ArrowSquareOut, Check } from "@phosphor-icons/react";
import type { HubMachineView } from "@navi/shared/hub";
import { useFloatingMenu, useMenuKeys } from "../components/floatingMenu.ts";
import { hubMachine } from "../lib/hubMachine.ts";
import { seenLabel } from "../lib/pairing.ts";
import { useDismissable } from "../lib/useDismissable.ts";
import { leaveTo, machineHome } from "./machineLeave.ts";
import { machineLabel, twinTag } from "./machineNames.ts";
import "./machine-switcher.css";

/** 一台不在线的电脑旁边那句：「3 小时前在线」。 */
export const lastOnline = (machine: Pick<HubMachineView, "lastSeenAt">): string =>
  machine.lastSeenAt ? `${seenLabel(machine.lastSeenAt)}在线` : "还没连上来过";

/** 不带修饰键的左键：别的点法（Cmd/Ctrl+点击、中键）照浏览器自己的来，开新标签页。 */
const plainClick = (event: ReactMouseEvent) => event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;

/**
 * 名下的电脑列出来挑一台。每一台都是真链接，点了在这个标签页换过去；行尾的图标开新标签页，指到这一行才露出来。
 * 不在线的也能点：过去是 Hub 的离线页，那里写着怎么让它连回来。
 */
export function MachineMenu({ machines, anchorRef, align = "start", side = "below", onClose }: {
  machines: HubMachineView[];
  anchorRef: RefObject<HTMLButtonElement | null>;
  align?: "start" | "end";
  side?: "below" | "above";
  onClose: () => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  useDismissable({ enabled: true, containerRef: menu, onClose, restoreFocusRef: anchorRef });
  const content = machines.map((machine) => `${machine.id}${machine.online}`).join();
  const place = useFloatingMenu(true, anchorRef, menu, { align, side }, content);
  const onKeyDown = useMenuKeys({ open: true, ready: !!place, panelRef: menu, anchorRef, onClose, contentKey: content });
  return createPortal(
    <div
      ref={menu}
      className={`ui-icon-menu is-floating machine-menu${align === "end" ? " is-end" : ""}${place?.up ? " is-above" : ""}`}
      role="menu"
      aria-label="换一台电脑"
      style={place?.style ?? { visibility: "hidden" }}
      onKeyDown={onKeyDown}
    >
      {machines.map((machine) => {
        const here = machine.id === hubMachine;
        const label = machineLabel(machine, machines);
        const tag = twinTag(machine, machines);
        const spoken = `${label}，${machine.online ? "在线" : `不在线，${lastOnline(machine)}`}`;
        const body = (
          <>
            <span className={`machine-menu__dot${machine.online ? " is-on" : ""}`} aria-hidden="true" />
            <span className="machine-menu__name">{machine.name}</span>
            {tag && <code>{tag}</code>}
            {!machine.online && <small>{lastOnline(machine)}</small>}
          </>
        );
        return (
          <div className="machine-menu__row" role="none" key={machine.id}>
            {here ? (
              <button type="button" role="menuitem" aria-current="true" aria-label={`${spoken}，正在看`} disabled>
                {body}
                <Check size={14} weight="bold" aria-hidden="true" />
              </button>
            ) : (
              <>
                <a
                  role="menuitem"
                  href={machineHome(machine.id)}
                  aria-label={spoken}
                  onClick={(event) => {
                    onClose();
                    if (!plainClick(event)) return;
                    event.preventDefault();
                    leaveTo(machineHome(machine.id), label);
                  }}
                >
                  {body}
                </a>
                <a
                  role="menuitem"
                  className="machine-menu__tab"
                  href={machineHome(machine.id)}
                  target="_blank"
                  rel="noopener"
                  aria-label={`在新标签页打开 ${label}`}
                  onClick={onClose}
                >
                  <ArrowSquareOut size={14} aria-hidden="true" />
                </a>
              </>
            )}
          </div>
        );
      })}
    </div>,
    document.body,
  );
}
