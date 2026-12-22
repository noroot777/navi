// 从这一页整页去别处（换一台电脑、去 Hub 的「我的账号」）都走这里：离开会丢东西时先问一句
// （MachineLeaveDialog），没有就直接走。Cmd+点击、新标签页打开的不经过这里，这一页原样留着。
import { withHubMachine } from "@navi/shared/hub";
import { leaveLosses } from "../lib/leaveGuard.ts";

export interface PendingLeave {
  url: string;
  /** 要去的地方，写进确认框：「家里 PC」。 */
  to: string;
  /** 离开就没了的东西。 */
  losses: string[];
}

let pending: PendingLeave | null = null;
const listeners = new Set<() => void>();

function set(next: PendingLeave | null): void {
  pending = next;
  for (const listener of listeners) listener();
}

export const pendingLeave = (): PendingLeave | null => pending;

export function subscribePendingLeave(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function leaveTo(url: string, to: string): void {
  const losses = leaveLosses();
  if (losses.length) set({ url, to, losses });
  else window.location.assign(url);
}

export const cancelLeave = (): void => set(null);

/** 某一台的首页。换过去不带现在这个地址：任务、项目都是这一台的，那一台上没有。 */
export const machineHome = (id: string): string => withHubMachine("/", id);

/** Hub 自己的「我的账号」页，不指明是哪一台。 */
export const HUB_ACCOUNT_PAGE = withHubMachine("/hub", null);
