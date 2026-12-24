// Bot 的写闸（docs/bots.md §1：对项目只读；验收、合并、推送永远是用户的）。
//
// 文件系统那一层由执行器沙箱管（executors/write-confine.ts），这里管的是另一条路：Bot 的回合凭证经 Navi MCP
// 打 HTTP。读一律放行（能读到什么由可见性裁，auth/visibility.ts）；写只认下面这几件，别的任务、项目、分组、
// 队列一律 403：
//   · 它自己那条对话上、回合本身要用的（交卷、留检查点、提问、「记住」、挂和停自己的哨兵、撤自己的定时消息），外加 CLI 钩子的回调；
//   · Bot 专用的接口（/api/bot-turn/…：派活、查账本，bot/turn-routes.ts 自己认身份）；
//   · 它**自己派出去的**任务上的两件（§4），都要带上回报里那件事的身份，提交时核对 —— 凭的是读到的那一回，排队期间
//     它已经换成了新的一回，动作就落不到新的那一回上：
//       答提问（代答、或转达用户的答复）带那一问的 questionOccurrence（task-question-record.ts 核）；
//       把失败的重派一次带那一次失败的 expectedFailure（/run 占住回合后核，task-failure-identity.ts）—— 用户先重跑、
//       又因为别的事失败了，Bot 凭上一次失败的判断起不了这一次，也不占掉那唯一一次重派。
// 这一道只管放不放行，不产生业务后果：每一次 HTTP 都穿过它，带同一个请求号的重试也穿过它（请求号回放在它后面，
// request-receipts.ts），在这里记账、占「重派过」会把一次回放算成又一次。所以：
//   · 代答的账在答复认领的那一笔事务里记（task-answer.ts → bot/ledger.ts `botAnswerLedger`）；
//   · 「同一条最多重派一次」在回放那一层之后（`botActionEffects`，main.ts 挂在 requestReceipts 后面）：回放直接交回
//     上一次的答复，走不到它。
// 哨兵由 Navi 代跑，创建层给它套上跟 Bot 同一份范围的沙箱（bot/monitor.ts）。托管服务不在名单里：它要开端口、写项目，
// 套不进那个沙箱（创建层另有一道，bot/registry.ts BOT_SERVICE_REFUSAL）。
//
// 用白名单而不是黑名单：普通任务的 MCP 工具（验收、改派、动队列、改任务）对 Bot 全都是越权，
// 黑名单会在下一个新工具上漏掉。
import type { Context, MiddlewareHandler } from "hono";
import { eq } from "drizzle-orm";
import { actorOf } from "../auth/context.js";
import { resourceProjectOf } from "../auth/resource-gate.js";
import { db } from "../db/index.js";
import { tasks } from "../db/schema.js";
import { botOfActor, type BotRow } from "./registry.js";
import { failureVersionOf } from "../task-result-version.js";
import { releaseRetry, reserveRetry } from "./ledger.js";

/** 自己那条对话上允许的写（`/api/tasks/<自己>/<这一段>…`）。 */
const OWN_TASK_ACTIONS = new Set(["complete", "pause", "ask", "bot-memory", "monitors"]);
/** 挂在任务下面、按自己项目认的全局 id 集合：自己的哨兵、自己托盘里的消息。 */
const OWN_RESOURCE_KINDS = new Set(["monitors", "scheduled-messages"]);
/** Bot 专用接口的前缀（bot/turn-routes.ts）。 */
export const BOT_TURN_PREFIX = "/api/bot-turn/";

export const BOT_READ_ONLY = "Bot 对项目只读：只能读可见项目的任务与会话，不能改任务、验收、合并或推送。要改东西请用 dispatch_task 在目标项目里派一条任务。";
export const BOT_RETRY_ONCE = "这条任务已经重派过一次，不能再重派了：把失败原因告诉用户，由用户决定怎么办。";
export const BOT_RETRY_FAILED_ONLY = "只能重派失败了的任务。";
export const BOT_RETRY_NEEDS_FAILURE = "重派要带上回报里那一次失败的 expectedFailure（原样传入）：用户可能已经重跑过、又因为别的事失败了，"
  + "不核对就会凭上一次失败的判断起跑这一次。手上没有就先别重派，等 Navi 送来这一次失败的回报。";
export const BOT_RETRY_STALE = "回报里那一次失败之后任务又跑过了（这一次不是你看过的那一次）：先别重派，等新的回报。";

export const BOT_ANSWER_NEEDS_OCCURRENCE = "代答要带上回报里那一问的 questionOccurrence（原样传入）：排队期间那一问可能已经答掉、又问了新的，"
  + "不核对就会把旧答案答到新问题上。手上没有就先别答，等 Navi 送来这一问的回报。";

type Decision = { allow: true } | { allow: false; status: 403 | 409; error: string };

const DENY: Decision = { allow: false, status: 403, error: BOT_READ_ONLY };

export function botWriteGate(): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method === "GET" || c.req.method === "HEAD" || c.req.method === "OPTIONS") return next();
    const bot = await botOfActor(actorOf(c));
    if (!bot) return next();
    const decision = await botWrite(c, bot);
    if (!decision.allow) return c.json({ error: decision.error }, decision.status);
    return next();
  };
}

/** Bot 自己派的任务上的 answer / run：返回那条任务；不是就 null。 */
async function ownDispatched(c: Context, bot: BotRow): Promise<{ action: "answer" | "run"; task: typeof tasks.$inferSelect } | null> {
  const resource = await resourceProjectOf(c.req.path);
  if (!resource || resource.kind !== "tasks" || resource.ident === bot.taskId) return null;
  const action = c.req.path.replace(/^\/api\/?/, "").split("/").filter(Boolean)[2];
  if (action !== "answer" && action !== "run") return null;
  const task = (await db.select().from(tasks).where(eq(tasks.id, resource.ident))).at(0);
  return task && task.dispatchedBy === bot.taskId ? { action, task } : null;
}

async function botWrite(c: Context, bot: BotRow): Promise<Decision> {
  const path = c.req.path;
  // CLI 钩子（内置 Monitor 改道）带着回合凭证回调，属于回合本身。
  if (path.startsWith("/api/hooks/")) return { allow: true };
  if (path.startsWith(BOT_TURN_PREFIX)) return { allow: true };
  const resource = await resourceProjectOf(path);
  if (!resource) return DENY;
  if (resource.kind !== "tasks") return OWN_RESOURCE_KINDS.has(resource.kind) && resource.projectId === bot.projectId ? { allow: true } : DENY;
  const action = path.replace(/^\/api\/?/, "").split("/").filter(Boolean)[2];
  if (resource.ident === bot.taskId) return action && OWN_TASK_ACTIONS.has(action) ? { allow: true } : DENY;
  const own = await ownDispatched(c, bot);
  if (!own) return DENY;
  const body = await c.req.json<{ questionOccurrence?: unknown; expectedFailure?: unknown }>().catch(() => null);
  const [identity, missing] = own.action === "run"
    ? [body?.expectedFailure, BOT_RETRY_NEEDS_FAILURE] : [body?.questionOccurrence, BOT_ANSWER_NEEDS_OCCURRENCE];
  return typeof identity === "string" && identity ? { allow: true } : { allow: false, status: 409, error: missing };
}

/**
 * 「同一条最多重派一次」：挂在请求号回放之后（main.ts），只有头一次执行走得到这里。不是回报里那一次失败的先挡回（不占）；
 * 再占「重派过一次」那一行（同一条只占得到一次，并发的两次只有一次占得到），接口没成功就撤掉 —— /run 占住回合后
 * 发现失败又换了一次（这里读过之后才换的）回 409，占的也一并撤掉。
 */
export function botActionEffects(): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method !== "POST") return next();
    const bot = await botOfActor(actorOf(c));
    const own = bot && await ownDispatched(c, bot);
    if (!bot || !own || own.action !== "run") return next();
    if (own.task.status !== "failed") return c.json({ error: BOT_RETRY_FAILED_ONLY }, 409);
    const expected = (await c.req.json<{ expectedFailure?: unknown }>().catch(() => null))?.expectedFailure;
    if (expected !== failureVersionOf(own.task)) return c.json({ error: BOT_RETRY_STALE, stale: true }, 409);
    const reserved = await reserveRetry({
      botId: bot.id, taskId: own.task.id, projectId: own.task.projectId, summary: `重派了失败的「${own.task.title || own.task.id}」`,
    });
    if (!reserved) return c.json({ error: BOT_RETRY_ONCE }, 409);
    let ok = false;
    try {
      await next();
      ok = c.res.status < 300;
    } finally {
      if (!ok) await releaseRetry(reserved);
    }
  };
}
