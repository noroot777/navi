// 用户把一条还没发出去的消息从待发送里撤回（DELETE /scheduled-messages/:mid）。
import { and, eq, isNull } from "drizzle-orm";
import type { Context } from "hono";
import { reopenAdviceDecision } from "./advice/asked.js";
import { bus } from "./bus.js";
import { db } from "./db/index.js";
import { scheduledMessages } from "./db/schema.js";
import { recoverPendingCheckpoints } from "./pending-checkpoint-recovery.js";
import { publishPendingMessages } from "./pending-messages.js";

export async function cancelPendingMessage(c: Context, mid: string): Promise<Response> {
  const m = (await db.select().from(scheduledMessages).where(eq(scheduledMessages.id, mid))).at(0);
  if (!m) return c.json({ error: "not found" }, 404);
  if (m.status !== "pending") return c.json({ error: "只能取消待发送的消息", status: m.status }, 409);
  // 投递租约挂着 = 有人**正在**把原话送进会话:此刻「取消成功」是谎报——原文可能已经
  // 送达并启动了回合,撤不回来(审查实测:cancel 200 而 transcript 已含原文)。取消与
  // beginDelivery 用同一对条件做 CAS(status=pending AND 租约为空),抢到租约的投递者
  // 赢;投递失败会把租约还回来,那时再取消不迟。
  if (m.deliveringSince) {
    return c.json({ error: "消息正在投递中，无法取消；投递失败会自动回到待发送", status: m.status }, 409);
  }
  let reopened = false;
  const canceled = await db.transaction(async (transaction) => {
    const rows = await transaction.update(scheduledMessages).set({ status: "canceled", deliveringSince: null })
      .where(and(
        eq(scheduledMessages.id, mid),
        eq(scheduledMessages.status, "pending"),
        isNull(scheduledMessages.deliveringSince),
      ))
      .returning({ id: scheduledMessages.id });
    // 撤回的正是他在顾问那道题上选的那句：题跟着回去等他重新选。
    if (rows.length) reopened = await reopenAdviceDecision(transaction, m.taskId, m.text);
    return rows;
  }, { behavior: "immediate" });
  if (!canceled.length) {
    return c.json({ error: "消息刚被开始投递或已发送，本次取消未生效" }, 409);
  }
  if (reopened) bus.publish({ type: "task.review", taskId: m.taskId });
  publishPendingMessages(m.taskId);
  await recoverPendingCheckpoints(m.taskId);
  return c.json({ canceled: true });
}
