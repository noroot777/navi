// 当场发出去的回复：先收下，再送。
//
// 「收下」只有一个意思：这句话连同它带的附件写进了待发送（enqueueMessage 那一笔），接口这时才答「发出去了」。
// 送给谁都在这之后 —— 常驻调度台的 stdin、CLI 进程都不在库的事务里，先送再记账的话，记账那一下没写成就再也
// 没人补：话已经被收下，附件却没归给任务。先落库就没有这个缺口：
//   · 送到了：这一行落 sent，写失败由租约接着补（delivery-lease.ts），不重送；
//   · 没起来（回合被别人占着、正在验收…）：把租约还回去，它就是托盘里一条普通的待发送；
//   · 进程死在中途：开机回收租约（reclaimStaleDeliveries）后照常补送。
//
// 这一行一落下就带着租约，扫描不会来抢，托盘也不闪一下。
import { createDeliveryLease } from "./delivery-lease.js";
import { continueTask } from "./orchestrator.js";
import { abortDelivery, cancelPendingMessage, enqueueMessage, flushPendingWhenTurnIdle, markSent, publishPendingMessages } from "./pending-messages.js";
import type { QueueSeat } from "./queue-seat.js";
import type { scheduledMessages } from "./db/schema.js";
import type { ContinueTaskOptions } from "./task-continue-options.js";

/** 返回时这句话已经收下；投递在后台接着走。`seat` = 替它占下的队列执行位，用完由这里还。 */
export async function sendReplyNow(
  message: Omit<Parameters<typeof enqueueMessage>[0], "leased">,
  options: ContinueTaskOptions,
  seat?: QueueSeat,
): Promise<void> {
  let row: typeof scheduledMessages.$inferSelect;
  try {
    row = await enqueueMessage({ ...message, leased: true });
  } catch (error) {
    await seat?.release();
    throw error;
  }
  void deliver(row, options, seat).catch((error) => console.error(`[navi] 回复投递 ${row.taskId} 异常:`, error));
}

async function deliver(row: typeof scheduledMessages.$inferSelect, options: ContinueTaskOptions, seat?: QueueSeat): Promise<void> {
  const lease = createDeliveryLease({ label: `任务 ${row.taskId} 的回复`, onAccepted: () => markSent(row), onReturn: () => {} });
  // 回合起来了就算送到，协议拒收、结果不明也一样：原话已经在会话里，这一轮怎么收场由它自己交代，不退回托盘再跑一遍。
  const landed = async () => { if (!lease.acceptance()) await lease.settle("accepted"); };
  let returned = false;
  try {
    if (await continueTask(row.taskId, row.text, { ...options, onInputSettled: landed })) await landed();
    else {
      await abortDelivery(row);
      publishPendingMessages(row.taskId);
      returned = true;
    }
  } catch (error) {
    if (lease.acceptance()) throw error;
    await cancelPendingMessage(row, `续聊未能启动：${error instanceof Error ? error.message : String(error)}`, "这句话");
  } finally {
    if (seat) await seat.release().catch((error) => console.error(`[navi] 回复续跑 ${row.taskId} 释放执行位失败:`, error));
    // 先放执行位再扫：扫描要重新认领它，自己还占着就会被当成「已有启动路径」挡回。
    if (returned) flushPendingWhenTurnIdle(row.taskId);
  }
}
