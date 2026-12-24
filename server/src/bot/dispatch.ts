// Bot 派活（docs/bots.md §4）：在它看得见的项目里建一条普通任务 —— 工作区按项目默认、照常验收，
// 跟用户从回复框派出去的一样，只是来源记成这个 Bot（dispatched_by = Bot 的对话，创建来源 = 那条对话的回合）。
//
// 审查跟别的智能体建任务同一套（shared/src/review-on-create.ts）：缺省带默认审查者的预约，"none" 不审、{ reviewer } 指定一位。
// 跟执行器不同，这一格 Bot 可以说：用户对它说「以后不用审」，它记下来、派活时照办，跟 MCP 建任务工具的 reviewer 是同一个口径。
//
// 交给谁只有三档，按顺序取第一个有的（§2「执行器」）：用户这句话里 @ 的执行器（按那句话的方向身份记，bot/turn-target.ts；
// 派活工具带上它收到的那句话的 directionToken，取的就是那一句的，不是「此刻最新的一句」）> Bot 的派活默认执行器（对话任务的 dispatch_target）> 项目自己的默认（行上留空，起跑时解析）。
// Bot 自己不挑执行器：工具上没有这几个参数，这一处也不收 —— 不然「@ 了谁就交给谁」就成了模型说了算。
//
// 暂停不拦派活：暂停只停定时和自动唤醒（那一层在待发送的投递判定里，pending-delivery-facts.ts），用户自己在对话里
// 要它派的照派（§7「对话照常」）。
//
// 任务正文只写那件事需要的信息（工具说明里这样要求它）：正文原样落库，Navi 不往里拼 Bot 的记忆或对话。
// 用户发给它的附件要转给任务，由它在 attachments 里明说（bot/files.ts botHandover）：跟用户建任务时带附件一样，清单接在
// 正文后面，文件跟建任务同一笔交给新任务。
import { parseDispatchTarget, type DispatchRunTarget } from "@navi/shared/dispatch-target";
import { parseCreateReviewChoice } from "@navi/shared/review-on-create";
import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { projects, tasks } from "../db/schema.js";
import { executorScopeForOwner } from "../auth/owned-executors.js";
import { agentTaskCreationOrigin } from "../task-creation-origin.js";
import { createTasks } from "../task-store.js";
import { ReviewOnCreateError } from "../review-on-create.js";
import { requestLaunch, sweepLaunchRequests } from "../launch-request.js";
import { attachmentsPrompt, id, now, taskBody } from "../util.js";
import { bindUploadsToTask, handUploads } from "../uploads.js";
import { botHandover } from "./files.js";
import type { BotRow } from "./registry.js";
import { botInputTarget } from "./turn-target.js";
import { botVisibleProjectIds } from "./scope.js";
import { recordBotLedger } from "./ledger.js";

export const BOT_TITLE_MAX = 120;

export interface BotDispatchInput {
  projectId?: unknown;
  title?: unknown;
  body?: unknown;
  /** 一起交给新任务的附件：用户在对话里发给它的那几份的路径。 */
  attachments?: unknown;
  /** 引出这次派活的那句话的方向身份（Bot 收到的最新用户方向附带的 directionToken）。 */
  directionToken?: unknown;
  /** 审查：缺省 = 默认审查者，"none" = 不审，{ reviewer } = 指定一位（CreateReviewChoice）。 */
  review?: unknown;
}

export type BotDispatchOutcome =
  | { ok: true; task: { id: string; title: string; projectId: string; projectName: string; target: DispatchRunTarget | null } }
  | { ok: false; status: 400 | 404 | 409; error: string };

export const BOT_DIRECTION_UNKNOWN = "directionToken 不认得：原样传入引出这次派活的那句话附带的 directionToken（最新用户方向里那个）。";

/** 这句话派出去的活交给谁（文件头三档里的前两档；都没有 = null，交给项目默认）。不认得这个身份给 undefined。 */
export async function botDispatchTarget(bot: BotRow, directionToken: string): Promise<DispatchRunTarget | null | undefined> {
  const mentioned = await botInputTarget(bot, directionToken);
  if (mentioned !== null) return mentioned;
  const conversation = (await db.select({ dispatchTarget: tasks.dispatchTarget }).from(tasks).where(eq(tasks.id, bot.taskId))).at(0);
  return parseDispatchTarget(conversation?.dispatchTarget);
}

export async function dispatchFromBot(bot: BotRow, input: BotDispatchInput): Promise<BotDispatchOutcome> {
  const projectId = typeof input.projectId === "string" ? input.projectId : "";
  const title = typeof input.title === "string" ? input.title.trim() : "";
  const body = typeof input.body === "string" ? input.body.trim() : "";
  const directionToken = typeof input.directionToken === "string" ? input.directionToken : "";
  if (!title || title.length > BOT_TITLE_MAX) return { ok: false, status: 400, error: `标题限 1–${BOT_TITLE_MAX} 字` };
  if (!body) return { ok: false, status: 400, error: "正文不能空：写清这件事要做什么、验收标准是什么" };
  const review = parseCreateReviewChoice(input.review) ?? "default";
  if (typeof review === "object" && "error" in review) return { ok: false, status: 400, error: review.error };
  // 看不见与不存在回同一句话（同 POST /tasks）。
  if (!projectId || !(await botVisibleProjectIds(bot)).has(projectId)) return { ok: false, status: 404, error: "项目不存在或你看不见它" };
  const project = (await db.select({ name: projects.name }).from(projects).where(eq(projects.id, projectId))).at(0);
  if (!project) return { ok: false, status: 404, error: "项目不存在或你看不见它" };

  const wanted = directionToken ? await botDispatchTarget(bot, directionToken) : undefined;
  if (wanted === undefined) return { ok: false, status: 409, error: BOT_DIRECTION_UNKNOWN };
  // 执行器是主人的个人资源：主人看不见的 id 当没给，按类型默认执行器降级（同建任务的口径）。
  const target = wanted && { ...wanted, executorId: (await executorScopeForOwner(bot.ownerUserId)).keep(wanted.executorId) ?? null };
  const files = await botHandover(bot, `${title}\n${body}`, input.attachments);
  if ("error" in files) return { ok: false, status: 400, error: files.error };
  const taskId = id();
  const at = now();
  try {
    await createTasks([{
      id: taskId, projectId, title, body: taskBody(body, taskId) + attachmentsPrompt(files.paths), mode: "single", workflowMode: "free",
      status: "backlog", labels: "[]", dependsOn: "[]", resumeDependsOn: "[]", autoTitle: false,
      agentType: target?.agentType ?? null, executorId: target?.executorId ?? null,
      model: target?.model ?? null, reasoningEffort: target?.reasoningEffort ?? null,
      ownerUserId: bot.ownerUserId, dispatchedBy: bot.taskId,
      creationOrigin: await agentTaskCreationOrigin(bot.taskId),
      review, createdAt: at, updatedAt: at,
    }], undefined, undefined, [], [], {
      // 开工请求跟任务同一笔落库（同「派出去」，dispatch-suggestion-launch.ts）：进程死在中间也不会留下一条没人起的任务。
      after: async (transaction) => {
        await bindUploadsToTask(files.paths, taskId, bot.ownerUserId, transaction);
        await handUploads(files.names, taskId, transaction);
        await requestLaunch([taskId], { source: "run", actingUserId: bot.ownerUserId }, transaction);
        await recordBotLedger({ botId: bot.id, kind: "dispatched", taskId, projectId, summary: `在「${project.name}」派了「${title}」`, at }, transaction);
      },
    });
  } catch (error) {
    // 指定的那位审查者在主人名下找不到：整条不建，退回去让 Bot 改（同 POST /tasks）。
    if (error instanceof ReviewOnCreateError) return { ok: false, status: 400, error: error.message };
    throw error;
  }
  void sweepLaunchRequests().catch((error) => console.error(`[navi] Bot 派出的任务 ${taskId} 催起跑出错:`, error));
  return { ok: true, task: { id: taskId, title, projectId, projectName: project.name, target } };
}
