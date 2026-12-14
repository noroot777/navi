// Bot 在自己回合里用的接口（Navi MCP 的 dispatch_task / read_bot_ledger / read_work_retro 打到这里）。只认 Bot 的回合凭证：
// 别的身份一律 403，写闸（bot/gate.ts）对这个前缀放行、由这里认身份。定时那几个在 bot/schedule-routes.ts。
//
//   POST /bot-turn/dispatch   在看得见的项目里派一条任务（bot/dispatch.ts）
//   GET  /bot-turn/ledger     查自己的账本，?day= 或 ?since=&until=（YYYY-MM-DD，缺省今天）
//   GET  /bot-turn/retro      查用户的工作回顾（bot/retro.ts），日子同上（一次至多 31 天），&q=关键词 &projects=a,b（缺省看得见的全部）
import type { Context, Hono } from "hono";
import { isLedgerDay } from "@navi/shared/bot";
import { localDay } from "@navi/shared/retro";
import { actorOf } from "../auth/context.js";
import { botOfActor } from "./registry.js";
import { dispatchFromBot, type BotDispatchInput } from "./dispatch.js";
import { readBotLedger, type LedgerRange } from "./ledger.js";
import { botVisibleProjectIds } from "./scope.js";
import { readBotRetro, retroDaysBetween } from "./retro.js";

const NOT_A_BOT = { error: "只有 Bot 能用这个接口" };

/** ?day= / ?since= / ?until= 读成查询范围；形状不对给错误句。账本和「派过的任务」共用。 */
export function ledgerRange(c: Context): LedgerRange | { error: string } {
  const day = c.req.query("day");
  const since = c.req.query("since") ?? day;
  const until = c.req.query("until") ?? day;
  for (const value of [since, until]) {
    if (value !== undefined && !isLedgerDay(value)) return { error: "日期要写成 YYYY-MM-DD" };
  }
  return { since, until };
}

export function mountBotTurnRoutes(api: Hono): void {
  api.post("/bot-turn/dispatch", async (c) => {
    const bot = await botOfActor(actorOf(c));
    if (!bot) return c.json(NOT_A_BOT, 403);
    const body = await c.req.json<BotDispatchInput>().catch(() => null);
    if (!body || typeof body !== "object") return c.json({ error: "请求体要是 JSON 对象" }, 400);
    const outcome = await dispatchFromBot(bot, body);
    return outcome.ok ? c.json(outcome.task, 201) : c.json({ error: outcome.error }, outcome.status);
  });

  api.get("/bot-turn/ledger", async (c) => {
    const bot = await botOfActor(actorOf(c));
    if (!bot) return c.json(NOT_A_BOT, 403);
    const range = ledgerRange(c);
    if ("error" in range) return c.json(range, 400);
    // 只给它此刻还看得见的项目上的那几笔（收回可见项目从下一轮起生效，账本也一样）；记忆、定时不挂项目，照给。
    const visible = await botVisibleProjectIds(bot);
    return c.json((await readBotLedger(bot.id, range)).filter((entry) => !entry.projectId || visible.has(entry.projectId)));
  });

  api.get("/bot-turn/retro", async (c) => {
    const bot = await botOfActor(actorOf(c));
    if (!bot) return c.json(NOT_A_BOT, 403);
    const range = ledgerRange(c);
    if ("error" in range) return c.json(range, 400);
    const today = localDay(Date.now());
    const since = range.since ?? range.until ?? today;
    const until = range.until ?? (range.since ? today : since);
    const days = retroDaysBetween(since, until);
    if (!Array.isArray(days)) return c.json(days, 400);
    // 只看这一轮看得见的项目；点名了就再收窄到点的那几个（看不见的当不存在）。
    const visible = await botVisibleProjectIds(bot);
    const named = c.req.query("projects")?.split(",").map((s) => s.trim()).filter(Boolean);
    const projectIds = named?.length ? [...new Set(named)].filter((projectId) => visible.has(projectId)) : [...visible];
    return c.json(await readBotRetro({ since, until, q: c.req.query("q") || undefined, projectIds }));
  });
}
