// Hub 上可能还留着、本机要撤回的绑定（state.ts 的 `cleanups`）：绑定的答复丢了、绑定作废了、解绑时 Hub 没联系上。
// 逐条按号去撤（hub-client.ts `unbindMachine`，Hub 只删那个号），撤成了、或者 Hub 说那个号已经不在了，才划掉。
// 按号撤，所以重试多少次、迟到多久都不会删到之后新绑的那条。
//
// 谁来撤：出事的那一下当场撤一次（routes.ts）；没撤成的，启动时和之后每分钟再试（`startHubCleanups`，只有拨隧道
// 的那份进程跑，同 connector.ts）；用户在设置页点「断开并解绑」时也当场再试一次。
import { HubCallError, unbindMachine } from "./hub-client.js";
import { hubLocalState, updateHubState, withoutCleanup, type HubCleanup } from "./state.js";

const RETRY_MS = 60_000;

export type CleanupOutcome = { done: boolean; error: string | null };

let running: Promise<void> | null = null;

/** 撤这一条，记下结果。Hub 签名验不过（401）就是这台 Hub 再也认不出这个请求了：照实留着原因，不再试。 */
export async function retractHubBinding(entry: Pick<HubCleanup, "hubUrl" | "bindingId">): Promise<CleanupOutcome> {
  let outcome: CleanupOutcome;
  let drop = false;
  try {
    await unbindMachine(entry.hubUrl, entry.bindingId);
    outcome = { done: true, error: null };
  } catch (error) {
    const status = error instanceof HubCallError ? error.status : 0;
    outcome = status === 404 ? { done: true, error: null } : { done: false, error: (error as Error).message };
    drop = status === 401;
    if (drop) console.warn(`[navi] Hub ${entry.hubUrl} 不认这台机器撤回绑定的签名（${outcome.error}），不再重试：去 Hub 的「我的账号」里解绑`);
  }
  await updateHubState((state) => {
    if (!state.cleanups.some((item) => item.bindingId === entry.bindingId)) return state;
    return outcome.done || drop
      ? { ...state, cleanups: withoutCleanup(state.cleanups, entry.bindingId) }
      : { ...state, cleanups: state.cleanups.map((item) => item.bindingId === entry.bindingId ? { ...item, lastError: outcome.error } : item) };
  });
  return outcome;
}

/** 把待撤回的都试一遍。同一时刻只跑一遍。 */
export function runHubCleanups(): Promise<void> {
  running ??= (async () => {
    try {
      for (const entry of (await hubLocalState()).cleanups) {
        const outcome = await retractHubBinding(entry);
        if (outcome.done) console.log(`[navi] 撤回了 Hub ${entry.hubUrl} 上没记下的那条绑定`);
      }
    } catch (error) {
      console.warn(`[navi] 撤回 Hub 上的绑定出错：${(error as Error).message}`);
    } finally {
      running = null;
    }
  })();
  return running;
}

/** 监听之后由 boot-work.ts 调一次（和隧道同一个条件：拿到单实例锁的那份进程）。没有待撤回的时候每一轮只读一下缓存。 */
export function startHubCleanups(): void {
  void runHubCleanups();
  setInterval(() => void runHubCleanups(), RETRY_MS).unref();
}
