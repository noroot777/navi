import { hubMachineId, withHubMachine, type HubBindingView } from "@navi/shared/hub";
import { Button } from "../components/ui.tsx";
import { seenLabel } from "../lib/pairing.ts";

/** 页面指明的那台的绑定。没指明、或者指的那台不在名下是 null —— 不拿别的一台顶上，解绑认的就是它。 */
export const selectedBinding = (bindings: HubBindingView[], machine: string | null): HubBindingView | null =>
  bindings.find((row) => hubMachineId(row.fingerprint) === machine) ?? null;

/** 「绑定本机」卡上绑着的电脑：说得清是哪一台就说那一台、可以解绑；说不清就列出来挑一台。 */
export function HubBoundMachines({ bindings, machine, online, busy, onUnbind }: {
  bindings: HubBindingView[];
  machine: string | null;
  /** 页面指明的那台此刻在不在线。 */
  online: boolean;
  busy: boolean;
  onUnbind: () => void;
}) {
  const selected = selectedBinding(bindings, machine);
  return (selected ? [selected] : bindings).map((row) => {
    const seen = row.lastSeenAt ? `上次在线 ${seenLabel(row.lastSeenAt)}` : "还没连上来过";
    return (
      <div className="settings-row" key={row.fingerprint}>
        <div>
          <b>{row.machineName || "我的电脑"}</b>
          <small>
            {selected && online ? "在线" : seen}
            {row.lastVersion ? ` · ${row.lastVersion}` : ""} · 指纹 {row.shortFingerprint}
          </small>
        </div>
        {selected
          ? <Button variant="ghost" disabled={busy} onClick={onUnbind}>解绑</Button>
          : <a className="ui-button ui-button--ghost" href={withHubMachine("/hub", hubMachineId(row.fingerprint))}>选这台</a>}
      </div>
    );
  });
}
