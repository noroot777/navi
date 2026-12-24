import { dbClient } from "./db/index.js";
import { abortDelivery, beginDelivery, cancelPendingMessage } from "./pending-messages.js";
import { scheduleRedelivery } from "./pending-redelivery.js";
import { HALTED_REASON } from "./pending-verdict.js";
import type { scheduledMessages } from "./db/schema.js";

type Row = typeof scheduledMessages.$inferSelect;
const recovering = new Map<string, Set<symbol>>();

/**
 * 「停止全组」盖了章的那几句当场了结，原文留在会话里。领不下来 = 正在被送：那一次自己收口时认得出章（下面 abortDelivery
 * 交回来的），扫过去就是在改别人手里那一行。
 */
export async function cancelHalted(messageIds: string[]): Promise<void> {
  for (const messageId of messageIds) {
    const claimed = await beginDelivery(messageId);
    if (claimed) await recoverPendingDelivery([claimed], new Map([[messageId, HALTED_REASON]]), [], HALTED_REASON);
  }
}

export function hasPendingDeliveryRecovery(taskId: string): boolean {
  return !!recovering.get(taskId)?.size;
}

/**
 * 一次没送成的投递的收口：`refused` 里点了名的了结并把理由告诉用户，其余连同取走的续跑交代一起归还、按退避重投。
 * 收口自己也可能撞上写库失败，那就一直补到落盘为止 —— 留着租约不放，那条消息就再也没人领。
 */
export async function recoverPendingDelivery(
  messages: Row[],
  refused: Map<string, string>,
  checkpoints: { restore: () => Promise<void> }[],
  reason: string,
  opts: { label?: string; onReleased?: () => void } = {},
): Promise<void> {
  const anchor = messages[0]!;
  const task = recovering.get(anchor.taskId) ?? new Set<symbol>();
  const recovery = Symbol(anchor.id);
  recovering.set(anchor.taskId, task);
  task.add(recovery);
  const cancellations = new Map(refused);
  let retry = messages.filter((message) => !refused.has(message.id));
  const receipts = [...checkpoints];
  let released = false;
  let attempts = 0;
  const forget = () => {
    task.delete(recovery);
    if (!task.size) recovering.delete(anchor.taskId);
  };
  const cancel = async () => {
    for (const [messageId, why] of cancellations) {
      await cancelPendingMessage(messages.find((message) => message.id === messageId)!, why, opts.label);
      cancellations.delete(messageId);
    }
  };
  const attempt = async (): Promise<void> => {
    if (dbClient.closed) {
      forget();
      return;
    }
    try {
      await cancel();
      if (!released) {
        const halted = await abortDelivery(retry);
        released = true;
        for (const messageId of halted) cancellations.set(messageId, HALTED_REASON);
        retry = retry.filter((message) => !halted.includes(message.id));
        if (retry.length) opts.onReleased?.();
        await cancel();
      }
      while (receipts.length) {
        await receipts.at(-1)!.restore();
        receipts.pop();
      }
      const at = Date.now();
      for (const message of retry) scheduleRedelivery(message, reason, at);
      forget();
    } catch (error) {
      const delay = Math.min(200 * 2 ** Math.min(attempts++, 8), 30_000);
      console.warn(`[navi] 未送达消息补偿失败 task=${anchor.taskId} message=${anchor.id}，${delay}ms 后继续补偿:`, error);
      const timer = setTimeout(() => void attempt(), delay);
      timer.unref?.();
    }
  };
  await attempt();
}
