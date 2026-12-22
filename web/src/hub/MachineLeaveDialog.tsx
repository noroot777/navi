import { useSyncExternalStore } from "react";
import { ArrowSquareOut } from "@phosphor-icons/react";
import { Button } from "../components/ui.tsx";
import { ConfirmDialog } from "../task-detail/ConfirmDialog.tsx";
import { cancelLeave, pendingLeave, subscribePendingLeave } from "./machineLeave.ts";
import "./hub.css";

/** 要换到另一台、而这一页有离开就没了的东西时问的那一句。默认走新标签页：这一页留着，什么都不丢。 */
export function MachineLeaveDialog() {
  const pending = useSyncExternalStore(subscribePendingLeave, pendingLeave);
  if (!pending) return null;
  return (
    <ConfirmDialog
      title={`打开「${pending.to}」`}
      eyebrow="LEAVE THIS PAGE"
      icon={<ArrowSquareOut size={19} weight="duotone" />}
      message={`离开这一页，${pending.losses.join("、")}就没了。`}
      confirmLabel="在新标签页打开"
      onConfirm={() => {
        window.open(pending.url, "_blank", "noopener");
        cancelLeave();
      }}
      onClose={cancelLeave}
    >
      <div className="hub-leave-anyway">
        <Button variant="ghost" onClick={() => window.location.assign(pending.url)}>不留了，直接过去</Button>
      </div>
    </ConfirmDialog>
  );
}
