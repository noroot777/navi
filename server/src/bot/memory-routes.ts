// Bot 记忆的 HTTP 接口（docs/bots.md §3）。
//
// 用户（只有主人，同 bot/routes.ts 的 ownBot）：
//   GET    /bots/:id/memory                       整本（在用的，最近改过的在前）+ 18/40
//   POST   /bots/:id/memory                       手动加一条 {text}
//   PATCH  /bots/:id/memory/:memoryId             改 {text, version}（version = 看到的那一版，之后被改过就 409 带回最新的）
//   DELETE /bots/:id/memory/:memoryId?version=    删（进归档；version 同上）
//   GET    /bots/:id/memory/archive               归档
//   GET    /bots/:id/memory/history               改动历史（?limit=&before=<上一页最后那次的 id>&memoryId=）
//   POST   /bots/:id/memory/changes/:changeId/undo  撤销一次改动
//   GET    /bots/:id/memory/turns                 每个回合记住 / 改了几条（?sessionId=）
//   POST   /bots/:id/memory/tidy                  现在整理一次（平时快满时自动跑）
//
// Bot 自己（回合凭证，挂在它的对话任务下，bot/gate.ts 只放行这一处写）：
//   GET    /tasks/:taskId/bot-memory              整本（MCP 起来时据此判断要不要给「记住」工具）
//   POST   /tasks/:taskId/bot-memory              「记住」：{action:add|edit|delete, …}
// 别人的凭证、普通任务一律当不存在（404）。
import type { Context, Hono } from "hono";
import { actorOf, type Actor } from "../auth/context.js";
import { NAVI_HEADERS, requestHeader } from "../request-headers.js";
import type { BotRow } from "./registry.js";
import { botOfActor } from "./registry.js";
import { remember } from "./memory-remember.js";
import {
  activeMemories, archivedMemories, BotMemoryError, memoryBook, memoryHistory, memoryTurnSummaries,
  undoMemoryChange, userAddMemory, userDeleteMemory, userEditMemory,
} from "./memory-store.js";
import { maybeTidyMemory, tidyMemory } from "./memory-tidy.js";

const NOT_FOUND = { error: "Bot 不存在" };

type OwnBot = (actor: Actor, botId: string) => Promise<BotRow | null>;

async function failed(c: Context, error: unknown) {
  if (!(error instanceof BotMemoryError)) throw error;
  return c.json({ error: error.message, ...(error.similar ? { similar: error.similar } : {}), ...(error.current ? { current: error.current } : {}) }, error.status);
}

const bodyOf = (c: Context) => c.req.json<Record<string, unknown>>().catch(() => null);

export function mountBotMemoryRoutes(api: Hono, ownBot: OwnBot): void {
  const withBot = (handler: (c: Context, bot: BotRow) => Promise<Response>) => async (c: Context) => {
    const bot = await ownBot(actorOf(c), c.req.param("id")!);
    if (!bot) return c.json(NOT_FOUND, 404);
    try {
      return await handler(c, bot);
    } catch (error) {
      return failed(c, error);
    }
  };

  api.get("/bots/:id/memory", withBot(async (c, bot) => c.json(await memoryBook(bot.id))));

  api.post("/bots/:id/memory", withBot(async (c, bot) => {
    const change = await userAddMemory(bot, (await bodyOf(c))?.text);
    maybeTidyMemory(bot, (await activeMemories(bot.id)).length);
    return c.json({ change, book: await memoryBook(bot.id) }, 201);
  }));

  api.patch("/bots/:id/memory/:memoryId", withBot(async (c, bot) => {
    const body = await bodyOf(c);
    const change = await userEditMemory(bot, c.req.param("memoryId")!, body?.text, body?.version);
    return c.json({ change, book: await memoryBook(bot.id) });
  }));

  api.delete("/bots/:id/memory/:memoryId", withBot(async (c, bot) => {
    const change = await userDeleteMemory(bot, c.req.param("memoryId")!, c.req.query("version"));
    return c.json({ change, book: await memoryBook(bot.id) });
  }));

  api.get("/bots/:id/memory/archive", withBot(async (c, bot) => c.json(await archivedMemories(bot.id))));

  api.get("/bots/:id/memory/history", withBot(async (c, bot) => {
    const limit = Math.min(Math.max(Math.trunc(Number(c.req.query("limit"))) || 50, 1), 200);
    return c.json(await memoryHistory(bot.id, { limit, before: c.req.query("before") ?? null, memoryId: c.req.query("memoryId") ?? null }));
  }));

  api.post("/bots/:id/memory/changes/:changeId/undo", withBot(async (c, bot) => {
    const change = await undoMemoryChange(bot, c.req.param("changeId")!);
    return c.json({ change, book: await memoryBook(bot.id) });
  }));

  api.get("/bots/:id/memory/turns", withBot(async (c, bot) => c.json(await memoryTurnSummaries(bot.id, c.req.query("sessionId") ?? null))));

  api.post("/bots/:id/memory/tidy", withBot(async (c, bot) => {
    const outcome = await tidyMemory(bot);
    return c.json({ ...outcome, book: await memoryBook(bot.id) });
  }));

  // ── Bot 自己 ──
  const asOwnBot = async (c: Context): Promise<BotRow | null> => {
    const bot = await botOfActor(actorOf(c));
    return bot && bot.taskId === c.req.param("taskId") ? bot : null;
  };

  api.get("/tasks/:taskId/bot-memory", async (c) => {
    const bot = await asOwnBot(c);
    return bot ? c.json(await memoryBook(bot.id)) : c.json({ error: "只有 Bot 自己的对话有记忆" }, 404);
  });

  api.post("/tasks/:taskId/bot-memory", async (c) => {
    const bot = await asOwnBot(c);
    if (!bot) return c.json({ error: "只有 Bot 自己的对话有记忆" }, 404);
    try {
      return c.json(await remember(bot, await bodyOf(c), requestHeader(c, NAVI_HEADERS.turnToken)?.trim() || null));
    } catch (error) {
      return failed(c, error);
    }
  });
}
