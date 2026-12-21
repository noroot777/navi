// Hub 上可能还留着、本机要撤回的绑定（state.ts 的 `cleanups`）：绑定的答复丢了、绑定作废了、解绑时 Hub 没联系上。
// 逐条按号去撤（hub-client.ts `unbindMachine`）：Hub 只删那个号、并给它留墓碑（之后迟到的创建被拒），答了撤成才划掉。
// 按号撤，所以重试多少次、迟到多久都不会删到之后新绑的那条。
//
// 谁来撤：出事的那一下当场撤一次（routes.ts，那一笔归它）；没撤成、或者进程重启前没来得及撤的，启动时和之后每分钟
// 再试（`startHubCleanups`，只有拨隧道的那份进程跑，同 connector.ts）—— 只接手没人占着的（state.ts `withCleanupScope`），
// 不碰一次还在进行的绑定。只有占着这一笔的才能撤（`retractHubBinding` 要作用域），没占到就不动它。用户在设置页点「断开并解绑」时也当场再试一遍。
import { clearEnv, readEnv } from "@navi/shared/env-names";
import { unbindMachine } from "./hub-client.js";
import { hubLocalState, UNCHANGED, updateHubState, withCleanupScope, withoutCleanup, type CleanupScope, type HubCleanup } from "./state.js";

// 测试把间隔调短，好在几秒内看到后台重试（test-hub-local-gate.ts）。读完就清掉，不往子进程里漏。
const RETRY_MS = Number(readEnv(process.env, "NAVI_TEST_HUB_CLEANUP_MS")) || 60_000;
clearEnv(process.env, "NAVI_TEST_HUB_CLEANUP_MS");

export type CleanupOutcome = { done: boolean; error: string | null };

let running: Promise<void> | null = null;

/**
 * 撤这一条，记下结果。只有占着这一笔的（`scope`）才去撤，没占着回「没撤」、什么也不动：另一处正在负责它。只有 Hub
 * 答了撤成才划掉；别的（连不上、5xx、签名验不过、答复读不懂）都留着，原因写进 `lastError`、设置页照实显示，之后接着重试。
 */
export async function retractHubBinding(scope: CleanupScope, entry: Pick<HubCleanup, "hubUrl" | "bindingId">): Promise<CleanupOutcome> {
  if (!scope.holds(entry.bindingId)) return { done: false, error: "这一条正由另一处在撤回" };
  let outcome: CleanupOutcome;
  try {
    await unbindMachine(entry.hubUrl, entry.bindingId);
    outcome = { done: true, error: null };
  } catch (error) {
    outcome = { done: false, error: (error as Error).message };
  }
  await updateHubState((state) => {
    if (!state.cleanups.some((item) => item.bindingId === entry.bindingId)) return UNCHANGED;
    return outcome.done
      ? { ...state, cleanups: withoutCleanup(state.cleanups, entry.bindingId) }
      : { ...state, cleanups: state.cleanups.map((item) => item.bindingId === entry.bindingId ? { ...item, lastError: outcome.error } : item) };
  });
  return outcome;
}

/** 接手一笔：和写状态排在同一队里核对「它还在、没人占着」，核对完当场占住。 */
async function takeOver(scope: CleanupScope, bindingId: string): Promise<boolean> {
  const taken = { ok: false };
  await updateHubState((state) => {
    taken.ok = state.cleanups.some((item) => item.bindingId === bindingId) && scope.hold(bindingId);
    return UNCHANGED;
  });
  return taken.ok;
}

/** 把没人占着的待撤回都试一遍。同一时刻只跑一遍。 */
export function runHubCleanups(): Promise<void> {
  running ??= (async () => {
    try {
      for (const entry of (await hubLocalState()).cleanups) {
        await withCleanupScope(async (scope) => {
          if (!(await takeOver(scope, entry.bindingId))) return;
          const outcome = await retractHubBinding(scope, entry);
          if (outcome.done) console.log(`[navi] 撤回了 Hub ${entry.hubUrl} 上没记下的那条绑定`);
        });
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
