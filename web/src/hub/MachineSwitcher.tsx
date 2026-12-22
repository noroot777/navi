import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import { CaretUpDown, Desktop } from "@phosphor-icons/react";
import { hubMachines, reloadHubMachines, subscribeHubMachines } from "./hubMachines.ts";
import { MachineMenu } from "./MachineMenu.tsx";
import { machineLabel, twinTag } from "./machineNames.ts";
import "./machine-switcher.css";

/** 状态栏最左边：看的是哪台电脑，点开换一台。只在经 Hub 打开、名下不止一台时有。 */
export function MachineSwitcher() {
  const { machines, current } = useSyncExternalStore(subscribeHubMachines, hubMachines);
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  if (!current || !machines || machines.length < 2) return null;
  const tag = twinTag(current, machines);
  return (
    <>
      <button
        ref={button}
        type="button"
        className="machine-switcher"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`正在看 ${machineLabel(current, machines)}，换一台电脑`}
        onClick={() => {
          if (!open) reloadHubMachines();
          setOpen((value) => !value);
        }}
      >
        <Desktop size={13} aria-hidden="true" />
        <span>{current.name}</span>
        {tag && <code>{tag}</code>}
        <CaretUpDown size={11} aria-hidden="true" />
      </button>
      {open && <MachineMenu machines={machines} anchorRef={button} side="above" onClose={close} />}
    </>
  );
}
