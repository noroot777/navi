// Bot 对话上下文与聊天记录的 HTTP 接口（docs/bots.md §2）。
//
//   GET  /bots/:id/context           模型这会儿看到的上下文：摘要、最近一刀、水位、是否正在压缩、最近一次失败
//   POST /bots/:id/context/compact   手动压缩，可附一句重点 {focus}；压缩在后台做（202），完了对话里出一条细线
//   POST /bots/:id/context/clear     清空上下文：从这里起从零开始（记忆、账本、派过的任务都还在）
//   GET  /bots/:id/history?q=        搜完整聊天记录（含已折进摘要、已清空的部分）
//   GET  /bots/self/history?q=       同上，给 Bot 自己的回合凭证用（MCP search_conversation）
//
// 在对话框里直接打 `/compact [重点]`、`/clear` 也走这里（task-reply.ts → `botContextCommand`），不交给 CLI 原生的那一套：
// 上下文由 Navi 管，CLI 自己压缩了 Navi 不知道，换执行器就接不上。
//
// 只有主人（账号本人）能看、能动；Bot 的回合凭证只能搜它自己的记录。
import type { Context, Hono } from "hono";
import { eq } from "drizzle-orm";
import { BOT_COMPACT_FOCUS_MAX, type BotContextCommandResult, type BotContextView, type BotHistoryHit } from "@navi/shared/bot";
import { db } from "../db/index.js";
import { tasks } from "../db/schema.js";
import { actorOf } from "../auth/context.js";
import { isDiagnosticSession } from "../turn-failure.js";
import { contextRatio } from "@navi/shared/usage";
import { sessionContext } from "../usage.js";
import { botOfActor, botOfTask, ownBot, type BotRow } from "./registry.js";
import { readConversation, type ConversationEntry } from "./context-record.js";
import { botSessionRows, compactingOf, failureOf, latestCut, pendingMarkers, type CutRow } from "./context-store.js";
import { clearBotContext, startManualCompaction } from "./context-compact.js";

const NOT_FOUND = { error: "Bot 不存在" };
const BUSY = "Bot 正在回答或正在整理上下文，等这一下结束再试";
const SNIPPET_RADIUS = 80;
const HISTORY_LIMIT_MAX = 50;

/** 关键词全都出现（不分大小写）的段，新的在前。 */
export function searchEntries(entries: readonly ConversationEntry[], cut: Pick<CutRow, "throughAt"> | null, query: string, limit = 20, withRecord = false): BotHistoryHit[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const hits: BotHistoryHit[] = [];
  for (const entry of [...entries].reverse()) {
    const haystack = [entry.text, ...entry.tools].join("\n");
    const lower = haystack.toLowerCase();
    if (!terms.every((term) => lower.includes(term))) continue;
    const at = lower.indexOf(terms[0]!);
    const from = Math.max(0, at - SNIPPET_RADIUS);
    const to = Math.min(haystack.length, at + terms[0]!.length + SNIPPET_RADIUS);
    const snippet = `${from > 0 ? "…" : ""}${haystack.slice(from, to).replace(/\s+/g, " ").trim()}${to < haystack.length ? "…" : ""}`;
    hits.push({
      at: entry.at || null, speaker: entry.speaker, snippet, inContext: !cut || entry.at > cut.throughAt,
      ...(withRecord ? { record: { sessionId: entry.sessionId, seq: entry.seq, turnStartedAt: entry.turnStartedAt } } : {}),
    });
    if (hits.length >= limit) break;
  }
  return hits;
}

async function history(c: Context, bot: BotRow, withRecord: boolean) {
  const query = (c.req.query("q") ?? "").trim();
  if (!query) return c.json({ error: "要给关键词 q" }, 400);
  const limit = Math.min(Math.max(Number(c.req.query("limit")) || 20, 1), HISTORY_LIMIT_MAX);
  const [entries, cut] = await Promise.all([readConversation(bot.taskId), latestCut(bot.id)]);
  return c.json(searchEntries(entries, cut, query, limit, withRecord));
}

export async function botContextView(bot: BotRow): Promise<BotContextView> {
  const [cut, rows, unmarked] = await Promise.all([latestCut(bot.id), botSessionRows(bot.taskId), pendingMarkers(bot.id)]);
  const latest = rows.filter((row) => !isDiagnosticSession(row) && row.endedAt)
    .sort((a, b) => (b.endedAt ?? "").localeCompare(a.endedAt ?? ""))[0];
  // 标了重建的那个水位属于马上要换掉的 CLI 会话，不报。
  const context = latest && !latest.contextRebuildAt ? sessionContext(latest) : null;
  return {
    compacting: !!compactingOf(bot.id),
    summary: cut?.kind === "compact" && cut.summary ? { text: cut.summary, at: cut.createdAt, trigger: cut.trigger } : null,
    lastCut: cut ? { kind: cut.kind, trigger: cut.trigger, at: cut.createdAt, focus: cut.focus } : null,
    usage: context ? { used: context.used, window: context.window, ratio: contextRatio(context) } : null,
    failure: failureOf(bot.id) ?? (unmarked.length ? {
      at: unmarked.at(-1)!.createdAt, trigger: unmarked.at(-1)!.trigger,
      error: `${unmarked.at(-1)!.kind === "clear" ? "上下文已清空" : "压缩已完成"}，但对话里的分隔线没写上（多半是磁盘或权限问题），下一轮开始前会补写`,
    } : null),
  };
}

async function idle(bot: BotRow): Promise<boolean> {
  const task = (await db.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, bot.taskId))).at(0);
  return !!task && task.status !== "running" && task.status !== "queued";
}

function focusOf(value: unknown): string | null | { error: string } {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return { error: "focus 要是一句话" };
  const focus = value.trim();
  if (focus.length > BOT_COMPACT_FOCUS_MAX) return { error: `重点最多 ${BOT_COMPACT_FOCUS_MAX} 字` };
  return focus || null;
}

type Outcome = { body: BotContextCommandResult | { error: string }; status: 200 | 202 | 400 | 409 };

const done = (contextCommand: BotContextCommandResult["contextCommand"], pending: boolean, text: string, status: 200 | 202): Outcome =>
  ({ body: { started: false, contextCommand, pending, text }, status });

async function compact(bot: BotRow, rawFocus: unknown): Promise<Outcome> {
  const focus = focusOf(rawFocus);
  if (focus && typeof focus === "object") return { body: focus, status: 400 };
  if (!(await idle(bot)) || startManualCompaction(bot, focus) === "busy") return { body: { error: BUSY }, status: 409 };
  return done("compact", true, "正在压缩较早的对话，压完对话里会出一条分隔线", 202);
}

async function clear(bot: BotRow): Promise<Outcome> {
  if (!(await idle(bot))) return { body: { error: BUSY }, status: 409 };
  const result = await clearBotContext(bot);
  if (result.status === "busy") return { body: { error: BUSY }, status: 409 };
  if (result.status === "empty") return done("clear", false, "上下文里本来就没有对话，不用清空", 200);
  return done("clear", false, result.marked ? "上下文已清空" : "上下文已清空，但对话里的分隔线没写上", 200);
}

/**
 * 对话框里打的 `/compact [重点]`、`/clear`（`/new` 同 `/clear`）：是 Bot 的对话就由 Navi 接下，给出要回的响应；
 * 不是 Bot、不是这几条命令就返回 null，照常往下走。
 */
export async function botContextCommand(taskId: string, request: { text?: string; attachments?: readonly string[]; deferred: boolean }): Promise<Outcome | null> {
  const match = /^\/(compact|clear|new)(?:\s+([\s\S]*))?$/.exec((request.text ?? "").trim());
  if (!match) return null;
  const bot = await botOfTask(taskId);
  if (!bot) return null;
  if (request.deferred) return { body: { error: "压缩、清空上下文不能定时或排在别的任务后面，请直接发送" }, status: 400 };
  // 这几条命令不发给模型，附件没处去：明说，不静默丢掉。
  if (request.attachments?.length) return { body: { error: "压缩、清空上下文不能带附件，请把附件单独发" }, status: 400 };
  return match[1] === "compact" ? compact(bot, match[2]?.trim() || null) : clear(bot);
}

export function mountBotContextRoutes(api: Hono): void {
  api.get("/bots/self/history", async (c) => {
    const bot = await botOfActor(actorOf(c));
    return bot ? history(c, bot, false) : c.json({ error: "只有 Bot 自己的回合能搜它的聊天记录" }, 404);
  });

  api.get("/bots/:id/history", async (c) => {
    const bot = await ownBot(actorOf(c), c.req.param("id"));
    return bot ? history(c, bot, true) : c.json(NOT_FOUND, 404);
  });

  api.get("/bots/:id/context", async (c) => {
    const bot = await ownBot(actorOf(c), c.req.param("id"));
    return bot ? c.json(await botContextView(bot)) : c.json(NOT_FOUND, 404);
  });

  api.post("/bots/:id/context/compact", async (c) => {
    const bot = await ownBot(actorOf(c), c.req.param("id"));
    if (!bot) return c.json(NOT_FOUND, 404);
    const body = await c.req.json<{ focus?: unknown }>().catch(() => ({} as { focus?: unknown }));
    const outcome = await compact(bot, body?.focus);
    return c.json(outcome.body, outcome.status);
  });

  api.post("/bots/:id/context/clear", async (c) => {
    const bot = await ownBot(actorOf(c), c.req.param("id"));
    if (!bot) return c.json(NOT_FOUND, 404);
    const outcome = await clear(bot);
    return c.json(outcome.body, outcome.status);
  });
}
