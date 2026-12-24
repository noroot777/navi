// 「停止全组」管到哪些话为止。
//
// 按下去那一刻，已经收下、该送了、还没送到的每一句，在它自己那一行盖上 `halted_at`。盖了章的只剩两个结局：正在送的
// 那一次已经送到了，照常记成送到；否则取消，原文留在会话里。谁都不许再替它开台 —— 重投的计时、没还完的租约、重启
// 之后的扫描、停下时还没登记的那次开台，问的都是同一件事：这一行有没有章。从前问的是「我这边记不记得它在等重投」，
// 那本账在内存里，一重启就没了，还在收口的那一段也问不到，停下的团队就被停之前的话又叫了起来。
//
// 没盖章的照旧：停之后说的、还没到点的定时消息、等别的任务完成的，以及哨兵的结果（后台的事，不是停之前说的话）。
// 执行者的汇报同样盖章，但不取消：它们留给下一台认领，只是不再为它们自己开一台。停的那一刻还没落库的（正在拼、正在排队
// 等投递的）没有行可盖，凭「这份汇报是第几次停之前的」认（haltMark / haltedSince）：它只活在这个进程里，记在内存里就够。
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { monitorIdFromOrigin } from "@navi/shared/monitor";
import { db } from "../db/index.js";
import { scheduledMessages, teamInbound } from "../db/schema.js";
import { withAfterGates } from "../pending-after.js";
import { isDueForDelivery } from "../pending-verdict.js";
import { now } from "../util.js";

const halts = new Map<string, { count: number; active: number }>();

/** 停止全组开始；返回的函数在停完时调。开始和停完各算一次：停的当中才拼好的汇报，也是停之前干的活。 */
export function beginHalt(taskId: string): () => void {
  const halt = halts.get(taskId) ?? { count: 0, active: 0 };
  halts.set(taskId, halt);
  halt.count++;
  halt.active++;
  return () => { halt.count++; halt.active--; };
}

export const isHalting = (taskId: string): boolean => !!halts.get(taskId)?.active;
/** 此刻是第几次停之后。拼汇报之前记下，送的时候交给 haltedSince。 */
export const haltMark = (taskId: string): number => halts.get(taskId)?.count ?? 0;
/** 记下 `mark` 之后又停过，或者正在停。 */
export const haltedSince = (taskId: string, mark: number): boolean => isHalting(taskId) || haltMark(taskId) !== mark;

/** 这个团队此刻还会被哪几句话叫起来（正在送的也算）：停止全组要盖章的就是它们，有一句就还有东西可停。 */
export async function wakingMessages(taskId: string): Promise<string[]> {
  const rows = await db.select().from(scheduledMessages)
    .where(and(eq(scheduledMessages.taskId, taskId), eq(scheduledMessages.status, "pending"), isNull(scheduledMessages.haltedAt)));
  const at = new Date();
  return (await withAfterGates(rows))
    .filter((message) => monitorIdFromOrigin(message.origin) === null && (message.deliveringSince || isDueForDelivery(message, at)))
    .map((message) => message.id);
}

/** 盖章，返回这一次盖上的。 */
export async function markHalted(taskId: string): Promise<string[]> {
  const waking = await wakingMessages(taskId);
  const haltedAt = now();
  const [marked] = await db.batch([
    db.update(scheduledMessages).set({ haltedAt })
      .where(and(inArray(scheduledMessages.id, waking), eq(scheduledMessages.status, "pending")))
      .returning({ id: scheduledMessages.id }),
    db.update(teamInbound).set({ haltedAt }).where(and(eq(teamInbound.taskId, taskId), isNull(teamInbound.haltedAt))),
  ]);
  return marked.map((message) => message.id);
}

/** 开台、写进调度台之前最后问一次：这句话是不是停之前说的。 */
export async function saidBeforeHalt(messageIds: readonly string[]): Promise<boolean> {
  return (await db.select({ id: scheduledMessages.id }).from(scheduledMessages)
    .where(and(inArray(scheduledMessages.id, [...messageIds]), isNotNull(scheduledMessages.haltedAt))).limit(1)).length > 0;
}
