// Bot 定时的接口（docs/bots.md §5；存取与触发在 bot/schedules.ts）。
//
// Bot 自己（回合凭证，Navi MCP 的 list_schedules / create_schedule / update_schedule / delete_schedule）：
//   GET    /bot-turn/schedules        自己的全部定时
//   POST   /bot-turn/schedules        建一条 { kind: once | cron, at?, cron?, message }
//   PATCH  /bot-turn/schedules/:sid   改时间 / 指令，或 { enabled } 暂停、恢复
//   DELETE /bot-turn/schedules/:sid   删
// 主人（Bot 侧栏「定时」）：
//   GET    /bots/:id/schedules        全部定时（含暂停的、跑过的一次性）
//   PATCH  /bots/:id/schedules/:sid   同上
//   DELETE /bots/:id/schedules/:sid   同上
// 写闸对 /bot-turn/ 前缀放行（bot/gate.ts），这里认身份；/bots/ 下的只认账号本人（bot/registry.ts `ownBot`）。
import type { Context, Hono } from "hono";
import type { BotScheduleInput, BotSchedulePatch } from "@navi/shared/bot-schedule";
import { actorOf } from "../auth/context.js";
import { botOfActor, type BotRow } from "./registry.js";
import { ownBot } from "./registry.js";
import { BotScheduleError, createBotSchedule, deleteBotSchedule, listBotSchedules, updateBotSchedule } from "./schedules.js";

const NOT_A_BOT = { error: "只有 Bot 能用这个接口" };
const NOT_FOUND = { error: "Bot 不存在" };

async function guarded(c: Context, work: () => Promise<Response>): Promise<Response> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof BotScheduleError) return c.json({ error: error.message }, error.status);
    throw error;
  }
}

const bodyOf = <T>(c: Context) => c.req.json<T>().catch(() => null);

function mountWrites(api: Hono, prefix: string, botOf: (c: Context) => Promise<BotRow | null>, missing: { error: string }, status: 403 | 404): void {
  api.patch(`${prefix}/schedules/:sid`, async (c) => {
    const bot = await botOf(c);
    if (!bot) return c.json(missing, status);
    const body = await bodyOf<BotSchedulePatch>(c);
    if (!body || typeof body !== "object") return c.json({ error: "请求体要是 JSON 对象" }, 400);
    return guarded(c, async () => c.json(await updateBotSchedule(bot, c.req.param("sid")!, body)));
  });
  api.delete(`${prefix}/schedules/:sid`, async (c) => {
    const bot = await botOf(c);
    if (!bot) return c.json(missing, status);
    return guarded(c, async () => {
      await deleteBotSchedule(bot, c.req.param("sid")!);
      return c.json({ deleted: true });
    });
  });
}

export function mountBotScheduleRoutes(api: Hono): void {
  const asBot = (c: Context) => botOfActor(actorOf(c));
  api.get("/bot-turn/schedules", async (c) => {
    const bot = await asBot(c);
    return bot ? c.json(await listBotSchedules(bot)) : c.json(NOT_A_BOT, 403);
  });
  api.post("/bot-turn/schedules", async (c) => {
    const bot = await asBot(c);
    if (!bot) return c.json(NOT_A_BOT, 403);
    const body = await bodyOf<BotScheduleInput>(c);
    if (!body || typeof body !== "object") return c.json({ error: "请求体要是 JSON 对象" }, 400);
    return guarded(c, async () => c.json(await createBotSchedule(bot, body), 201));
  });
  mountWrites(api, "/bot-turn", asBot, NOT_A_BOT, 403);

  const owned = (c: Context) => ownBot(actorOf(c), c.req.param("id")!);
  api.get("/bots/:id/schedules", async (c) => {
    const bot = await owned(c);
    return bot ? c.json(await listBotSchedules(bot)) : c.json(NOT_FOUND, 404);
  });
  mountWrites(api, "/bots/:id", owned, NOT_FOUND, 404);
}
