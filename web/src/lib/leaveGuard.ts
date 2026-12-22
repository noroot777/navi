// 整页离开之前，这一页上有没有离开就没了的东西（正在传的附件、没存的备忘……）。换一台电脑看是整页载入
// （docs/hub.md 6.7），内存里的都不会跟过去；回复框和新建任务框的草稿自己存得住（lib/DraftStore.tsx），不在此列。
//
// 谁手里有这种东西谁来登记：组件里用 `useLeaveHold`，组件之外的 store 用 `registerLeaveCheck`。
import { useEffect } from "react";

type LeaveCheck = () => string | null;
const checks = new Set<LeaveCheck>();

/** 登记一处检查：有会丢的就回一个说得出口的名字（「正在上传的附件」），没有回 null。 */
export function registerLeaveCheck(check: LeaveCheck): () => void {
  checks.add(check);
  return () => { checks.delete(check); };
}

/** 组件挂着、`active` 为真的这段时间里，离开会丢掉 `what`。 */
export function useLeaveHold(active: boolean, what: string): void {
  useEffect(() => (active ? registerLeaveCheck(() => what) : undefined), [active, what]);
}

/** 现在离开会丢掉哪些，同名的只说一次。 */
export function leaveLosses(): string[] {
  return [...new Set([...checks].map((check) => check()).filter((what): what is string => !!what))];
}
