// Bot 的账本（docs/bots.md §6「Bot 自己的账本」）：派了什么、哪条完成 / 失败 / 提问、代答了什么、重派了哪条、
// 记忆增改删、定时运行。**全由 Navi 在事件发生的那一处记**，模型没有写账本的入口 —— 它说「我派了」不算，
// 任务真建出来了才算。
//
// 记账的位置（每一种只有一处）：
//   dispatched   bot/dispatch.ts（任务那一笔提交之后）
//   done / failed / question / reviewed   db/schema-bots.ts 的触发器（事情落库的那一笔里由库自己记，跟叫不叫醒 Bot 无关：
//                用户先一步验收、归档、重跑了，提醒可以省，账不能省）
//   answered   task-answer.ts（Bot 答它派的任务的提问：跟认领那一问同一笔事务，`botAnswerLedger`）
//   retried    bot/gate.ts `botActionEffects`（Bot 重跑它派的失败任务：请求号回放之后，只有头一次执行算）
//   schedule_ran  db/schema-bots.ts 的触发器（定时消息写成 sent 的那一笔，哪个投递入口送的都一样）
//   memory_*      记忆那一侧（还没做；接口在这里，按同一句 recordBotLedger 记）
//
// 可见项目不在记账时判：账照记，读的时候按此刻看得见的项目筛（bot/turn-routes.ts、bot/routes.ts）。
//
// 记账失败只记日志，不影响事件本身 —— 账本是事后可查的记录，不是事件的前提。重派那一行例外：它同时是
// 「同一任务最多一次」的锁（唯一索引 bot_ledger_retry_once），先占后放，见 reserveRetry。
import { and, asc, eq, gte, lte } from "drizzle-orm";
import { localDay } from "@navi/shared/retro";
import type { BotLedgerEntry, BotLedgerKind } from "@navi/shared/bot";
import { db } from "../db/index.js";
import { botLedger } from "../db/schema.js";
import type { QuestionRecord } from "@navi/shared/questions";
import type { Actor } from "../auth/context.js";
import { id, now } from "../util.js";
import { botOfActor } from "./registry.js";

type Writer = Pick<typeof db, "insert">;

export interface LedgerInput {
  botId: string;
  kind: BotLedgerKind;
  summary: string;
  taskId?: string | null;
  projectId?: string | null;
  at?: string;
}

const SUMMARY_MAX = 400;

function ledgerRow(input: LedgerInput): BotLedgerEntry {
  const at = input.at ?? now();
  const summary = input.summary.replace(/\s+/g, " ").trim();
  return {
    id: id(), botId: input.botId, kind: input.kind, day: localDay(at), at,
    taskId: input.taskId ?? null, projectId: input.projectId ?? null,
    summary: summary.length > SUMMARY_MAX ? `${summary.slice(0, SUMMARY_MAX - 1)}…` : summary,
  };
}

/** 记一笔。出错照抛：要跟别的写同一笔提交的调用方传事务进来。 */
export async function recordBotLedger(input: LedgerInput, writer: Writer = db): Promise<BotLedgerEntry> {
  const row = ledgerRow(input);
  await writer.insert(botLedger).values(row);
  return row;
}

/** 记一笔，失败只留日志（事件已经发生了，记不上账不能把它撤回）。 */
export function noteBotLedger(input: LedgerInput): void {
  void recordBotLedger(input).catch((error) =>
    console.error(`[navi] Bot 账本记账失败 bot=${input.botId} kind=${input.kind}:`, error));
}

/**
 * 占下「这条任务重派过一次」。占到了给那一行的 id（接口没成功就 releaseRetry 撤掉），已经重派过给 null。
 * 用唯一索引而不是先查后写：Bot 一轮里并发两次 run_task，先查都会看到「还没重派过」。
 */
export async function reserveRetry(input: Omit<LedgerInput, "kind">): Promise<string | null> {
  const row = ledgerRow({ ...input, kind: "retried" });
  const written = await db.insert(botLedger).values(row).onConflictDoNothing().returning({ id: botLedger.id });
  return written.length ? row.id : null;
}

export async function releaseRetry(entryId: string): Promise<void> {
  await db.delete(botLedger).where(eq(botLedger.id, entryId));
}

/** 这条任务已经被重派过几次（0 或 1）。叫醒 Bot 时写进去，让它知道还能不能再派。 */
export async function retriedTimes(taskId: string): Promise<number> {
  return (await db.select({ id: botLedger.id }).from(botLedger)
    .where(and(eq(botLedger.taskId, taskId), eq(botLedger.kind, "retried")))).length;
}

export type LedgerRange = { since?: string; until?: string };

/** 按天查（含两端），按时间先后。不给范围 = 今天。 */
export async function readBotLedger(botId: string, range: LedgerRange = {}): Promise<BotLedgerEntry[]> {
  const today = localDay(Date.now());
  const since = range.since ?? range.until ?? today;
  const until = range.until ?? (range.since ? today : since);
  const rows = await db.select().from(botLedger)
    .where(and(eq(botLedger.botId, botId), gte(botLedger.day, since), lte(botLedger.day, until)))
    .orderBy(asc(botLedger.at), asc(botLedger.id));
  return rows as BotLedgerEntry[];
}

/**
 * 答复的人是不是派这条任务的 Bot：是就给一个在认领那一问的事务里记「代答」的函数，不是给 null。认领没命中（问题已经
 * 变了）就不会调它；带同一个请求号的重试回放上一次的答复、不再认领，也不会记第二遍。
 */
export async function botAnswerLedger(actor: Actor, task: { id: string; projectId: string; title: string; dispatchedBy: string | null }):
  Promise<((writer: Writer, record: QuestionRecord) => Promise<void>) | null> {
  const bot = await botOfActor(actor);
  if (!bot || task.dispatchedBy !== bot.taskId) return null;
  return async (writer, record) => {
    // 答复放在前面、问题截短：账本摘要有长度上限，长问题不能把答了什么挤掉。
    await recordBotLedger({
      botId: bot.id, kind: "answered", taskId: task.id, projectId: task.projectId, at: record.answeredAt,
      summary: `答复「${task.title || task.id}」：${record.answer}（问题：${clip(record.question ?? "", 80)}）`,
    }, writer);
  };
}

const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max - 1)}…` : text;

export async function deleteBotLedger(botId: string): Promise<void> {
  await db.delete(botLedger).where(eq(botLedger.botId, botId));
}
