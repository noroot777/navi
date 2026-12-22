import { useState } from "react";
import type { HubBindingView } from "@navi/shared/hub";
import { bindingMachine, lastOnline, machineLabel, twinTag } from "../hub/machineNames.ts";
import { ConfirmDialog } from "../task-detail/ConfirmDialog.tsx";

/** Hub 的用户名单里，这个人绑着的几台电脑，一台一行；「解绑」指到那一行才露出来。 */
export function UserMachines({ owner, bindings, onUnbind }: {
  owner: string;
  bindings: HubBindingView[];
  /** 停用中的账号不给解绑：连接已经断了，绑定要留着等恢复。 */
  onUnbind: ((binding: HubBindingView, label: string) => void) | null;
}) {
  const [confirming, setConfirming] = useState<HubBindingView | null>(null);
  const all = bindings.map(bindingMachine);
  const labelOf = (binding: HubBindingView) => machineLabel(bindingMachine(binding), all);
  if (!bindings.length) return null;
  return (
    <>
      <ul className="users-machines" aria-label={`${owner} 绑定的电脑`}>
        {bindings.map((binding) => {
          const machine = bindingMachine(binding);
          const tag = twinTag(machine, all);
          return (
            <li key={binding.fingerprint}>
              <span>{machine.name}</span>
              {tag && <code>{tag}</code>}
              <small>{lastOnline(binding)}</small>
              {onUnbind && <button type="button" aria-label={`解绑 ${owner} 的「${labelOf(binding)}」`} onClick={() => setConfirming(binding)}>解绑</button>}
            </li>
          );
        })}
      </ul>
      {confirming && onUnbind && (
        <ConfirmDialog
          title={`解绑 ${owner} 的「${labelOf(confirming)}」`}
          message="它上面的 Navi 会当场断开，要再用得拿新的绑定码重新绑。"
          confirmLabel="解绑"
          danger
          onConfirm={() => {
            setConfirming(null);
            onUnbind(confirming, labelOf(confirming));
          }}
          onClose={() => setConfirming(null)}
        />
      )}
    </>
  );
}
