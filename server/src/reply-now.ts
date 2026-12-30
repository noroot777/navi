// 当场发出去的回复：先收下，再送。
//
// 「收下」只有一个意思：这句话连同它带的附件写进了待发送（enqueueMessage 那一笔），接口这时才答「发出去了」。
// 送给谁都在这之后 —— 常驻调度台的 stdin、CLI 进程都不在库的事务里，先送再记账的话，记账那一下没写成就再也
// 没人补：话已经被收下，附件却没归给任务。先落库就没有这个缺口：进程死在中途，开机回收租约
// （reclaimStaleDeliveries）后照常补送。
//
// 送的那一段跟排着的消息是同一条（pending-dispatch.ts）：送没送到只认协议回执，明确收下才落 sent，明确拒收退回重投，
// 说不清就留在途。回合起来了、原话写进了会话记录，都不等于智能体收到了。
//
// 这一行一落下就带着租约，扫描不会来抢；它没等过，托盘也不列它（delivery-fence.ts 的 neverWaited），没送成退回来才列。
import { dispatchPendingMessage } from "./pending-dispatch.js";
import { enqueueMessage } from "./pending-messages.js";
import type { QueueSeat } from "./queue-seat.js";
import type { scheduledMessages } from "./db/schema.js";
import type { ContinueTaskOptions } from "./task-continue-options.js";

type Row = typeof scheduledMessages.$inferSelect;

/**
 * 返回时这句话已经收下；投递在后台接着走。`options` = 这一次起跑的参数。
 * `seat` = 替它占下的队列执行位，用完由投递那一段还；`team` = 送给常驻调度台。
 */
export async function sendReplyNow(
  message: Omit<Parameters<typeof enqueueMessage>[0], "leased">,
  options: ContinueTaskOptions,
  { seat, team }: { seat?: QueueSeat; team?: boolean } = {},
): Promise<void> {
  let row: Row;
  try {
    row = await enqueueMessage({ ...message, leased: true });
  } catch (error) {
    await seat?.release();
    throw error;
  }
  deliverAccepted(row, options, { seat, team });
}

/** 已经带着租约落了库的那一行，当场送出去（答复跟认领那一问同一笔落库，见 task-answer.ts）。 */
export function deliverAccepted(row: Row, options: ContinueTaskOptions, { seat, team }: { seat?: QueueSeat; team?: boolean } = {}): void {
  const at = Date.now();
  void dispatchPendingMessage(row, { spans: { dueAt: at, busyMs: 0, queuedAt: at }, seat, team, immediate: options })
    .catch((error) => console.error(`[navi] 回复投递 ${row.taskId} 异常:`, error));
}
