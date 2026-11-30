// 开机时把工作回顾的后台整理挂起来：每 30 秒看一眼有没有活（空闲到点的任务、该跑的每日收口、
// 补历史的下一批），回合放锁之后过了空闲等待再专门叫一次，不必干等下一个 30 秒。
import { onTurnReleasedAlso } from "../turn-release.js";
import { kickRetro, RETRO_TIMING } from "./worker.js";

const TICK_MS = 30_000;

export function startRetroWorker(): void {
  setTimeout(kickRetro, 10_000).unref();
  setInterval(kickRetro, TICK_MS).unref();
  onTurnReleasedAlso(() => {
    setTimeout(kickRetro, RETRO_TIMING.idleMs + 2_000).unref();
  });
}
