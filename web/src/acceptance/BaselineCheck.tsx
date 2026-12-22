import type { AcceptGateState } from "@navi/shared/accept-gate";
import { CheckRow } from "./CheckRow.tsx";

/**
 * 前置命令的基准挡在门禁之前的那一行：任务分支还没含最新的目标分支、合并预览做不出来（撞冲突的那一种
 * 由 ConflictCheck 说）。都是红的，但**不禁用主按钮**：确认层里取消「运行」（这次跳过）本来就不判基准，
 * 服务端也是这个口径。
 */
export function BaselineCheck({ issue }: { issue: NonNullable<AcceptGateState["baselineIssue"]> }) {
  return (
    <CheckRow check="baseline" tone="block"
      text={issue.reason === "accept_gate_target_behind"
        ? <>还没含有最新的 <code>{issue.targetBranch}</code></>
        : <>和 <code>{issue.targetBranch}</code> 的合并预览做不出来</>} />
  );
}
