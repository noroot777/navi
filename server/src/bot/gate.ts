// Bot 的写闸（docs/bots.md §1：对项目只读；验收、合并、推送永远是用户的）。
//
// 文件系统那一层由执行器沙箱管（executors/write-confine.ts），这里管的是另一条路：Bot 的回合凭证经 Navi MCP
// 打 HTTP。读一律放行（能读到什么由可见性裁，auth/visibility.ts）；写只认**它自己那条对话**上、回合本身要用的
// 几件事（交卷、留检查点、提问、「记住」、撤自己的定时消息），外加 CLI 钩子的回调。别的任务、项目、分组、队列一律 403 ——
// 它要改东西得派任务（派活工具由后续任务按同一道闸放开）。
// 哨兵和托管服务不在名单里：那是 Navi 代跑的进程，不在沙箱里（创建层另有一道，bot/registry.ts BOT_SPAWN_REFUSAL）。
//
// 用白名单而不是黑名单：普通任务的 MCP 工具（验收、改派、动队列、改任务）对 Bot 全都是越权，
// 黑名单会在下一个新工具上漏掉。
import type { MiddlewareHandler } from "hono";
import { actorOf } from "../auth/context.js";
import { resourceProjectOf } from "../auth/resource-gate.js";
import { botOfActor } from "./registry.js";

/** 自己那条对话上允许的写（`/api/tasks/<自己>/<这一段>…`）。 */
const OWN_TASK_ACTIONS = new Set(["complete", "pause", "ask", "bot-memory"]);
/** 挂在任务下面、按自己项目认的全局 id 集合：自己托盘里的消息。 */
const OWN_RESOURCE_KINDS = new Set(["scheduled-messages"]);

export const BOT_READ_ONLY = "Bot 对项目只读：只能读可见项目的任务与会话，不能改任务、验收、合并或推送。要改东西请在目标项目里派一条任务。";

export function botWriteGate(): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method === "GET" || c.req.method === "HEAD" || c.req.method === "OPTIONS") return next();
    const bot = await botOfActor(actorOf(c));
    if (!bot) return next();
    if (await botMayWrite(c.req.path, bot)) return next();
    return c.json({ error: BOT_READ_ONLY }, 403);
  };
}

async function botMayWrite(path: string, bot: { taskId: string; projectId: string }): Promise<boolean> {
  // CLI 钩子（内置 Monitor 改道）带着回合凭证回调，属于回合本身。
  if (path.startsWith("/api/hooks/")) return true;
  const resource = await resourceProjectOf(path);
  if (!resource) return false;
  if (resource.kind === "tasks") {
    const action = path.replace(/^\/api\/?/, "").split("/").filter(Boolean)[2];
    return resource.ident === bot.taskId && !!action && OWN_TASK_ACTIONS.has(action);
  }
  return OWN_RESOURCE_KINDS.has(resource.kind) && resource.projectId === bot.projectId;
}
