// **对根下刀**:停止和收尾的每一刀(首刀、补刀)都走这里。
//
// POSIX 上授权和发信号在同一个同步段里,原样不动。Windows 上「核过是它」和「按号终止」之间隔着别的进程
// 的起落,号可以在这中间换主人,所以那边不拿一份读数去授权 `taskkill`,而是把**根的代次**交给
// process-kill-win.ts,由它在同一个句柄上核完再动手。
//
// **那条路靠 PowerShell,它坏了也得停得掉整棵树**(系统限制跑脚本、起不来、卡住)。自己 spawn 的那种
// 有另一份保证可用:Node 一直握着它的句柄,而且只在事件循环上才会关 —— 所以确认它还没退之后,**同步**跑
// `taskkill /T`,跑完之前这个号换不了主人。代价是服务停住约 0.2 秒,只在这种时候付。接回来的手里没有句柄,
// 这时一刀不发,责任照旧落账。
import { execFileSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { IS_WINDOWS, killTree } from "../platform.js";
import { TREE_NOT_WHOLE, killTreeOfGeneration, type KillVerdict } from "../process-kill-win.js";
import { childKillAuthorized, childStillOurs, ownProcessOf } from "./child-identity.js";
import { rootGeneration } from "./root-life.js";

/** 正常不到 1 秒。超过这么久还没答,就当 PowerShell 用不了。 */
const HANDLE_KILL_MS = 3_000;

// 合成句柄与真进程算同一个,所以按真的那份记。
const rootFaults = new WeakMap<ChildProcess, string>();

/** 记下「根结束了、底下没收全」。收尾据此不答「收干净了」。 */
export function noteRootFault(child: ChildProcess, why: string): void {
  rootFaults.set(ownProcessOf(child) ?? child, why);
}

export const rootFaultOf = (child: ChildProcess): string | null =>
  rootFaults.get(ownProcessOf(child) ?? child) ?? null;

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
  const asked = killOnHandle(child, pid);
  const verdict = own ? await within(asked, HANDLE_KILL_MS) : await asked;
  if (verdict === "foreign" || verdict === "changed") return false;
  if (verdict === null && own && childStillOurs(own) && !taskkillWhileHeld(pid)) {
    noteRootFault(child, TREE_NOT_WHOLE);
    try { own.kill("SIGKILL"); } catch { /* 已经退了 */ }
  }
  return true;
}

async function killOnHandle(child: ChildProcess, pid: number): Promise<KillVerdict | "foreign" | null> {
  const { gen, ours } = await rootGeneration(child);
  if (!ours) return "foreign";
  const verdict = gen ? await killTreeOfGeneration({ pid, gen }) : null;
  // 记在这里而不是调用方:超过时限才答出来的那次也得算数。
  if (verdict === "partial") noteRootFault(child, TREE_NOT_WHOLE);
  return verdict;
}

function within<T>(asked: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms, null);
    asked.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** 只能在刚确认过 `childStillOurs` 的同一个同步段里调(理由见文件头)。返回整棵是不是都结束了。 */
function taskkillWhileHeld(pid: number): boolean {
  try {
    execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", timeout: 5_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}
