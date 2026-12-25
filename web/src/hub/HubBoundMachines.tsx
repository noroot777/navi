import type { HubMachineView } from "@navi/shared/hub";
import { Button } from "../components/ui.tsx";
import { MachineName } from "./MachineName.tsx";
import { followMachineLink, machineHome } from "./machineLeave.ts";
import { lastOnline, machineLabel, twinTag } from "./machineNames.ts";

/** 「绑定本机」卡上绑着的电脑，一台一行：在不在线、改名、打开它、解绑它。 */
export function HubBoundMachines({ machines, watching, busy, onRename, onUnbind }: {
  machines: HubMachineView[];
  /** 这一页就是哪台的工作台（那台不用再「打开」）；Hub 自己的那几页是 null。 */
  watching: string | null;
  busy: boolean;
  onRename: (machine: HubMachineView, name: string) => Promise<boolean>;
  onUnbind: (machine: HubMachineView) => void;
}) {
  return machines.map((machine) => {
    const label = machineLabel(machine, machines);
    const tag = twinTag(machine, machines);
    return (
      <div className="settings-row" key={machine.fingerprint}>
        <div>
          <span className="hub-machine-title">
            <MachineName machine={machine} label={label} onRename={onRename} tag={tag && <code className="hub-machine-tag">{tag}</code>} />
          </span>
          <small>{machine.online ? "在线" : lastOnline(machine)}{machine.version ? ` · ${machine.version}` : ""}</small>
        </div>
        <div className="hub-machine-actions">
          {machine.id !== watching ? (
            <a className="ui-button ui-button--ghost" href={machineHome(machine.id)} aria-label={`打开「${label}」`}
              onClick={(event) => followMachineLink(event, machine.id, label)}>打开</a>
          ) : machines.length > 1 && <span>正在看</span>}
          <Button variant="ghost" disabled={busy} aria-label={`解绑「${label}」`} onClick={() => onUnbind(machine)}>解绑</Button>
        </div>
      </div>
    );
  });
}
