// 问 Hub：这个账号名下有哪几台电脑。
//
// 第一期的 Hub 还没有 `/hub/machines`，一个账号只绑得了一台；那台是谁，从它的绑定列表里拿：指纹是同一把，编号照样
// 算得出来。所以不管新旧，手机每一刻都说得清连着的是哪台，换绑了也认得出来，不用拿「名下只有一台」去猜。
// 纯模块，scripts/test-hub-machines.mjs 直接跑它。
import { hubMachineId, type HubBindingView, type HubMachineView } from "@navi/shared/hub";
import type { AuthState } from "@navi/shared/multiuser";
import { ApiError } from "./request.ts";

type Ask = <T>(path: string) => Promise<T>;

export async function fetchHubMachines(ask: Ask): Promise<HubMachineView[]> {
  try {
    return listOf<HubMachineView>(await ask("/hub/machines"));
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 404)) throw error;
  }
  const [state, bindings] = await Promise.all([ask<AuthState>("/auth/state"), ask<HubBindingView[]>("/hub/bindings")]);
  const me = state.user?.id;
  if (!me) throw new ApiError(401, "请先登录", null);
  // 管理员看得到全部人的绑定，只认自己的。
  return listOf<HubBindingView>(bindings).filter((b) => b.userId === me).map((b) => ({
    id: hubMachineId(b.fingerprint),
    name: b.machineName.trim() || `电脑 ${b.shortFingerprint}`,
    fingerprint: b.fingerprint,
    shortFingerprint: b.shortFingerprint,
    online: state.hub?.online === true,
    lastSeenAt: b.lastSeenAt,
    version: b.lastVersion,
    boundAt: b.boundAt,
  }));
}

function listOf<T>(value: unknown): T[] {
  if (!Array.isArray(value)) throw new Error("Hub 的答复看不懂");
  return value as T[];
}
