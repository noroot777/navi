import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, lte, ne, or } from "drizzle-orm";
import type { ChatContextStatus, ChatMessage } from "@navi/shared/chat";
import { db } from "../db/index.js";
import { chatContextEntries as entries, chatContextStates as states, chatMessages, chatRooms, chatSummaries as summaries } from "../db/schema.js";
import { now } from "../util.js";
import { contextEntries, contextMessage, estimateChatTokens } from "./context-format.js";

// 完成后的消息冻结为只含正文的记录；排队状态、时间戳和后续任务状态不再反复改动提示词前缀。
export async function captureChatHistory(roomId: string): Promise<number> {
  return (await captureChatSnapshot(roomId)).cutoff;
}

export async function captureChatSnapshot(roomId: string): Promise<{ cutoff: number; tail: string[] }> {
  return db.transaction(async (tx) => {
    const pending = (await tx.select({ id: chatMessages.id, createdAt: chatMessages.createdAt }).from(chatMessages)
      .where(and(eq(chatMessages.roomId, roomId), inArray(chatMessages.status, ["queued", "running"])))
      .orderBy(asc(chatMessages.createdAt), asc(chatMessages.id)).limit(1)).at(0);
    const beforePending = pending ? or(lt(chatMessages.createdAt, pending.createdAt), and(eq(chatMessages.createdAt, pending.createdAt), lt(chatMessages.id, pending.id))) : undefined;
    const fields = { id: chatMessages.id, role: chatMessages.role, author: chatMessages.author, body: chatMessages.body, status: chatMessages.status, modelReply: chatMessages.modelReply };
    const unfrozen = and(eq(chatMessages.roomId, roomId), ne(chatMessages.role, "system"), inArray(chatMessages.status, ["done", "failed", "stopped"]), isNull(entries.sequence));
    for (;;) {
      const missing = await tx.select(fields)
        .from(chatMessages).leftJoin(entries, eq(entries.messageId, chatMessages.id))
        .where(and(unfrozen, beforePending))
        .orderBy(asc(chatMessages.createdAt), asc(chatMessages.id)).limit(500);
      if (!missing.length) break;
      for (const message of missing) {
        // 超长正文切成多条（见 contextEntries）。`message_id` 唯一，所以第一块沿用消息 id
        // ——`unfrozen` 的 leftJoin 认的就是它，后续块按确定性后缀排开，重入时一样冲突跳过。
        for (const [index, content] of contextEntries({ ...message, role: message.role as ChatMessage["role"] }).entries()) {
          await tx.insert(entries).values({ roomId, messageId: index ? `${message.id}#${index + 1}` : message.id, content, tokens: estimateChatTokens(`${content}\n`) }).onConflictDoNothing();
        }
      }
    }
    // 未完成回复之后的已完成消息只进入本次快照，等缺口补齐后再按原时间顺序冻结。
    const tail = pending ? await tx.select(fields).from(chatMessages).leftJoin(entries, eq(entries.messageId, chatMessages.id))
      .where(unfrozen).orderBy(asc(chatMessages.createdAt), asc(chatMessages.id)) : [];
    const cutoff = (await tx.select({ sequence: entries.sequence }).from(entries).where(eq(entries.roomId, roomId)).orderBy(desc(entries.sequence)).limit(1)).at(0)?.sequence ?? 0;
    return { cutoff, tail: tail.map((message) => contextMessage({ ...message, role: message.role as ChatMessage["role"] })) };
  });
}

/**
 * 只取当前生效的那份摘要，不把历史原文读进内存。侧聊在「当前消息自己就吃光预算」时靠它
 * 降级：历史给消息让路，但已有摘要还是要带上（见 context.ts `prepare`）。
 */
export async function readChatSummary(roomId: string, cutoff: number) {
  return (await db.select().from(summaries).where(and(eq(summaries.roomId, roomId), lte(summaries.throughSequence, cutoff)))
    .orderBy(desc(summaries.throughSequence), desc(summaries.id)).limit(1)).at(0);
}

export async function readChatHistory(roomId: string, cutoff: number) {
  const summary = await readChatSummary(roomId, cutoff);
  const messages = await db.select().from(entries).where(and(eq(entries.roomId, roomId), gt(entries.sequence, summary?.throughSequence ?? 0), lte(entries.sequence, cutoff)))
    .orderBy(asc(entries.sequence));
  return { summary, messages, tokens: (summary?.tokens ?? 0) + messages.reduce((sum, message) => sum + message.tokens, 0) };
}

export async function contextState(roomId: string) {
  return (await db.select().from(states).where(eq(states.roomId, roomId))).at(0);
}

export async function setContextState(roomId: string, status: ChatContextStatus["status"], error: string | null = null) {
  const updatedAt = now();
  const value = { roomId, status, error, updatedAt, failedAt: status === "failed" ? updatedAt : null };
  await db.transaction(async (tx) => {
    if (!(await tx.select({ id: chatRooms.id }).from(chatRooms).where(eq(chatRooms.id, roomId))).length) return;
    await tx.insert(states).values(value).onConflictDoUpdate({ target: states.roomId, set: value });
  });
}

export async function acknowledgeContextFailure(roomId: string) {
  // 提示归位后仍保留原因和时间，供冷却再次阻止回复时使用。
  await db.update(states).set({ status: "idle", updatedAt: now() })
    .where(and(eq(states.roomId, roomId), eq(states.status, "failed")));
}

export async function showContextFailure(roomId: string) {
  await db.update(states).set({ status: "failed", updatedAt: now() })
    .where(and(eq(states.roomId, roomId), eq(states.status, "idle")));
}

export async function chatContextStatus(roomId: string): Promise<ChatContextStatus> {
  const state = await contextState(roomId);
  const summary = (await db.select({ id: summaries.id }).from(summaries).where(eq(summaries.roomId, roomId)).limit(1)).at(0);
  const error = state?.status === "failed" || state?.status === "stopped" ? state.error : null;
  return { status: (state?.status ?? "idle") as ChatContextStatus["status"], error, hasSummary: !!summary };
}

export async function chatHasPending(roomId: string) {
  return (await db.select({ id: chatMessages.id }).from(chatMessages)
    .where(and(eq(chatMessages.roomId, roomId), inArray(chatMessages.status, ["queued", "running"]))).limit(1)).length > 0;
}

export async function recoverChatContext() {
  await repairLegacyContextMessages();
  await db.update(states).set({ status: "stopped", error: "服务重启，历史整理已中断；已保存的摘要和原文仍保留，下次发消息时按需继续。", updatedAt: now() })
    .where(eq(states.status, "compacting"));
}

async function repairLegacyContextMessages() {
  await db.transaction(async (tx) => {
    let after = 0;
    for (;;) {
      const rows = await tx.select({ entry: entries, message: chatMessages }).from(entries)
        .innerJoin(chatMessages, eq(chatMessages.id, entries.messageId))
        .where(and(gt(entries.sequence, after), eq(chatMessages.role, "agent"), inArray(chatMessages.status, ["failed", "stopped"])))
        .orderBy(asc(entries.sequence)).limit(500);
      if (!rows.length) break;
      for (const { entry, message } of rows) {
        after = entry.sequence;
        const original = contextMessage({ ...message, role: "agent", status: undefined, modelReply: undefined });
        if (entry.content !== original) continue;
        const content = contextMessage({ ...message, role: "agent" });
        if (content === original) continue;
        await tx.update(entries).set({ content, tokens: estimateChatTokens(`${content}\n`) }).where(eq(entries.sequence, entry.sequence));
        // 原消息和序号保留；受错误归属影响的当前上下文摘要由修正后的历史按需重建。
        await tx.delete(summaries).where(and(eq(summaries.roomId, entry.roomId), gte(summaries.throughSequence, entry.sequence)));
      }
    }
  });
}
