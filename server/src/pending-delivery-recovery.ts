import { and, eq } from "drizzle-orm";
import { monitorIdFromOrigin } from "@navi/shared/monitor";
import { db, dbClient } from "./db/index.js";
import { abortDelivery, beginDelivery, cancelPendingMessage } from "./pending-messages.js";
import { awaitingRedelivery, scheduleRedelivery } from "./pending-redelivery.js";
import { scheduledMessages } from "./db/schema.js";

type Row = typeof scheduledMessages.$inferSelect;
const recovering = new Map<string, Set<symbol>>();

/** 用户把任务停下了：没送成、正等着重投的那几句不再送，原文留在会话里。还没到点的定时消息、哨兵的结果照旧留着。 */
export async function cancelRedeliveries(taskId: string, reason: string): Promise<void> {
  const rows = await db.select().from(scheduledMessages)
    .where(and(eq(scheduledMessages.taskId, taskId), eq(scheduledMessages.status, "pending")));
  for (const row of rows) {
    if (monitorIdFromOrigin(row.origin) !== null || !awaitingRedelivery(row.id)) continue;
    // 先领下来再取消：领不下来 = 正在被送，扫过去就是在改别人手里那一行。
    const claimed = await beginDelivery(row.id);
    if (claimed) await recoverPendingDelivery([claimed], new Map([[claimed.id, reason]]), [], reason);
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
  const retry = messages.filter((message) => !refused.has(message.id));
  const receipts = [...checkpoints];
  let released = false;
  let attempts = 0;
  const forget = () => {
    task.delete(recovery);
    if (!task.size) recovering.delete(anchor.taskId);
  };
  const attempt = async (): Promise<void> => {
    if (dbClient.closed) {
      forget();
      return;
    }
    try {
      for (const [messageId, why] of cancellations) {
        await cancelPendingMessage(messages.find((message) => message.id === messageId)!, why, opts.label);
        cancellations.delete(messageId);
      }
      if (!released) {
        await abortDelivery(retry);
        released = true;
        if (retry.length) opts.onReleased?.();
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
