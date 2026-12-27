// **对根下刀**:停止和收尾的每一刀(首刀、补刀)都走这里。
//
// POSIX 上授权和发信号在同一个同步段里,原样不动。Windows 上「核过是它」和「按号终止」之间隔着别的进程
// 的起落,号可以在这中间换主人,所以那边不拿一份读数去授权 `taskkill`,而是把**根的代次**交给
// process-kill-win.ts,由它在同一个句柄上核完再动手。
import type { ChildProcess } from "node:child_process";
import { IS_WINDOWS, killTree } from "../platform.js";
import { killTreeOfGeneration } from "../process-kill-win.js";
import { childKillAuthorized, ownProcessOf } from "./child-identity.js";
import { rootGeneration } from "./root-life.js";

/**
 * 返回「这个根还要不要盯着看它退」。`false` = 一刀没发、也不该发:号上已经不是它,或者证不出是它。
 * 发了却没打中(不让碰、PowerShell 没答出来)仍答 `true`,由调用方那次复查如实说它还在。
 *
 * POSIX 上在返回之前信号就已经发出去了(没有 `await`),不等它也行。
 */
export async function killRoot(child: ChildProcess, sig: NodeJS.Signals): Promise<boolean> {
  const pid = child.pid;
  if (!pid) return false;
  if (!IS_WINDOWS) {
    if (!childKillAuthorized(child)) return false;
    killTree(pid, sig);
    return true;
  }
  const own = ownProcessOf(child);
  const { gen, ours } = await rootGeneration(child);
  if (!ours) return false;
  const verdict = gen ? await killTreeOfGeneration({ pid, gen }) : null;
  // 自己 spawn 的那种,Node 手里一直握着它的句柄:PowerShell 用不了时,这一下仍然只会打中它。
  if (verdict === null) try { own?.kill("SIGKILL"); } catch { /* 已经退了 */ }
  return verdict !== "changed";
}
