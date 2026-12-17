// Bot 的增删改查（docs/bots.md §1、§7「新建与设置」、§8）。
//
// 一个 Bot 落成三样东西，建和删都是这三样一起：
//  · 家目录（BOTS_DIR/<id>）—— 它唯一能写的地方（executors/write-confine.ts），不在任何项目里；
//  · 隐藏项目（projects.bot_id = 这个 Bot，仓库路径 = 家目录，非 git、不开 worktree）——
//    所有列表面都摘掉它（bot/registry.ts），访问只对主人和它自己的回合凭证开（auth/visibility.ts）；
//  · 那个项目里唯一一条长期任务 = 它的对话。会话、回合、停止、待发送消息、哨兵、换执行器全走任务那一套。
//    对话任务一直停在 done：每一轮都按「续聊」结算（bot/turn.ts），回合结束回到 done，不需要交卷。
//
// 为什么借任务而不是另起一张「对话」表：会话续跑、忙时排队 / 引导 / 撤回、停止、哨兵唤醒、
// dispatchedBy 派单链、团队调度者的唤醒，任务这条链上都已经有了、也都被回归测试钉着；另起一套
// 等于把这些再写一遍。代价是「这条任务不是项目里的活」要在列表面一处处摘掉，判据收在 registry.ts。
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { and, eq, isNotNull, isNull, max, ne, or } from "drizzle-orm";
import { BOT_NAME_MAX, BOT_PERSONA_MAX, botAvatarSeeds, parseBotAvatar, type BotAvatar, type BotCreateInput, type BotPatchInput, type BotView } from "@navi/shared/bot";
import { parseDispatchTarget, type DispatchRunTarget } from "@navi/shared/dispatch-target";
import type { AgentType, TaskStatus } from "@navi/shared";
import { db } from "../db/index.js";
import { bots, projects, sessionTurns, tasks } from "../db/schema.js";
import { BOTS_DIR, UPLOADS_DIR } from "../paths.js";
import { id, now } from "../util.js";
import { type Actor, ownerIdOf } from "../auth/context.js";
import { executorScopeForOwner } from "../auth/owned-executors.js";
import { canReadUpload } from "../uploads.js";
import { normalizeTarget } from "../dispatch-suggestion-input.js";
import { createTasks, publishTaskUpdated } from "../task-store.js";
import { BOT_AGENT_REFUSAL, BOT_AGENT_TYPES, invalidateBotIndex, noteBotCreated, type BotRow } from "./registry.js";
import { republishWaitsOf } from "../pending-wait.js";
import { bus } from "../bus.js";

/** 主人开着的每个页面重拉 Bot 列表（另一个页面建 / 改 / 删的，这边的窄栏也得跟上）。 */
export function publishBotsChanged(row: Pick<BotRow, "ownerUserId">): void {
  bus.publish({ type: "bots.changed", ownerUserId: row.ownerUserId });
}

export class BotInputError extends Error {
  readonly status: 400 | 404 | 409;
  constructor(message: string, status: 400 | 404 | 409 = 400) {
    super(message);
    this.name = "BotInputError";
    this.status = status;
  }
}

/**
 * Bot 最后一次说完一轮的时刻（窄栏头像的「还没看」，web/src/bot/botUnread.ts）。认回合账（session_turns）收口的那一刻：
 * 改名、换执行器、改派活默认这些写任务行的动作都推不动它，新建的空对话没有回合就是 null。被停下 / 被新消息截断的
 * 回合不算 —— 是人自己打断的，不是 Bot 说完了。
 *
 * 只认**每一回合自己**的事实（收没收口、结局），不 JOIN 会话行：会话行跨回合复用，上面的 side_turn 等属性是最近
 * 那一轮的，拿它筛历史会让后一轮改写前面回合的归类。Bot 对话上也没有「不算说话」的旁路回合：压缩、清空由 Navi
 * 自己做、不开回合（bot/context-routes.ts）；剩下的计划模式、CLI 原生命令都在对话里留下了要人看的回复。
 */
async function lastReplyAt(taskId: string): Promise<string | null> {
  const row = (await db
    .select({ at: max(sessionTurns.endedAt) })
    .from(sessionTurns)
    .where(and(
      eq(sessionTurns.taskId, taskId),
      isNotNull(sessionTurns.endedAt),
      or(isNull(sessionTurns.outcome), ne(sessionTurns.outcome, "stopped")),
    ))).at(0);
  return row?.at ?? null;
}

export async function botView(row: BotRow): Promise<BotView> {
  const task = (await db.select().from(tasks).where(eq(tasks.id, row.taskId))).at(0);
  return {
    id: row.id,
    name: row.name,
    avatar: row.avatar,
    persona: row.persona,
    executor: {
      agentType: (task?.agentType as AgentType | null) ?? null,
      executorId: task?.executorId ?? null,
      model: task?.model ?? null,
      reasoningEffort: task?.reasoningEffort ?? null,
    },
    dispatchTarget: parseDispatchTarget(task?.dispatchTarget),
    visibleProjectIds: row.visibleProjectIds ?? null,
    paused: row.paused,
    ownerUserId: row.ownerUserId,
    taskId: row.taskId,
    conversationStatus: (task?.status as TaskStatus | undefined) ?? "done",
    lastReplyAt: await lastReplyAt(row.taskId),
    homeDir: row.homeDir,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function createBot(actor: Actor, input: BotCreateInput): Promise<BotRow> {
  const owner = ownerIdOf(actor);
  const name = botName(input.name);
  const persona = botPersona(input.persona ?? "");
  const avatar = input.avatar === undefined ? { kind: "seed" as const, seed: botAvatarSeeds(1)[0]! } : await botAvatar(actor, input.avatar);
  const visibleProjectIds = await botProjects(input.visibleProjectIds);
  const scope = await executorScopeForOwner(owner);
  const executor = botExecutor(input.executor ? normalizeTarget(input.executor, scope, "executor") : null);
  const dispatchTarget = input.dispatchTarget ? botTarget(normalizeTarget(input.dispatchTarget, scope, "dispatchTarget")) : null;

  const botId = id();
  const projectId = id();
  const taskId = id();
  const homeDir = join(BOTS_DIR, botId);
  // 家目录先建：它在库外，进不了事务。进程死在落库之前会留下一个空目录，不收：家目录根可能被
  // 几个实例共用（paths.ts BOTS_DIR 不随库走），本库里没有这一行证明不了它没有主人。
  mkdirSync(homeDir, { recursive: true });
  const at = now();
  const row: BotRow = {
    id: botId, ownerUserId: owner, name, avatar, persona, visibleProjectIds, paused: false,
    projectId, taskId, homeDir, createdAt: at, updatedAt: at,
  };
  try {
    // 隐藏项目、Bot、对话任务同一笔事务落库：要么三样都在，要么一样都没有（进程死在中间也一样）。
    await createTasks([{
      id: taskId, projectId, title: name, body: "", mode: "single", workflowMode: "free",
      // 对话一直停在 done：每一轮都是续聊（bot/turn.ts）。
      status: "done", useWorktree: false, autoTitle: false,
      agentType: executor?.agentType ?? null, executorId: executor?.executorId ?? null,
      model: executor?.model ?? null, reasoningEffort: executor?.reasoningEffort ?? null,
      dispatchTarget: dispatchTarget ? JSON.stringify(dispatchTarget) : null,
      ownerUserId: owner, creationOrigin: JSON.stringify({ kind: "user" }),
      createdAt: at, updatedAt: at, endedAt: at,
    }], undefined, undefined, [], [], {
      before: async (transaction) => {
        await transaction.insert(projects).values({
          id: projectId, name, repoPath: homeDir, apiKeys: null, workflowId: null,
          useWorktreeDefault: false, previewCommand: null, previewConfig: null, commandsConfig: null,
          acceptCommit: true, acceptAutoCommit: false, acceptGateCommand: null, acceptGatePrepare: null,
          acceptGateBaseline: "branch", browserCdpDomains: [], ownerUserId: owner, botId, createdAt: at,
        });
        await transaction.insert(bots).values(row);
      },
      // 提交的那一刻同步认下这个 Bot：紧接着广播的 task.created 要按 Bot 私有过滤（auth/event-filter.ts）。
      onCommitted: () => noteBotCreated(row),
    });
  } catch (error) {
    // 提交之后的读回、广播也可能抛：那时三行已经在了，一起撤掉。
    await db.delete(tasks).where(eq(tasks.id, taskId));
    await db.delete(bots).where(eq(bots.id, botId));
    await db.delete(projects).where(eq(projects.id, projectId));
    await invalidateBotIndex();
    rmSync(homeDir, { recursive: true, force: true });
    throw error;
  }
  publishBotsChanged(row);
  return row;
}

export async function updateBot(actor: Actor, row: BotRow, input: BotPatchInput): Promise<BotRow> {
  const patch: Partial<typeof bots.$inferInsert> = {};
  if (input.name !== undefined) patch.name = botName(input.name);
  if (input.persona !== undefined) patch.persona = botPersona(input.persona);
  if (input.avatar !== undefined) patch.avatar = await botAvatar(actor, input.avatar);
  if (input.visibleProjectIds !== undefined) patch.visibleProjectIds = await botProjects(input.visibleProjectIds);
  if (input.paused !== undefined) {
    if (typeof input.paused !== "boolean") throw new BotInputError("paused 只能是 true 或 false");
    patch.paused = input.paused;
  }
  // Bot 自己的执行器和派活默认都是对话任务上的列：换了下一轮就用新的（turn-session-pick.ts 按智能体挑会话，
  // 换了智能体就开新会话、带上前一位的记录指引）。正在跑的这一轮不受影响。
  const taskPatch: Partial<typeof tasks.$inferInsert> = {};
  if (input.executor !== undefined || input.dispatchTarget !== undefined) {
    const scope = await executorScopeForOwner(row.ownerUserId);
    if (input.executor !== undefined) {
      const executor = botExecutor(input.executor ? normalizeTarget(input.executor, scope, "executor") : null);
      Object.assign(taskPatch, {
        agentType: executor?.agentType ?? null, executorId: executor?.executorId ?? null,
        model: executor?.model ?? null, reasoningEffort: executor?.reasoningEffort ?? null,
      });
    }
    if (input.dispatchTarget !== undefined) {
      const target = input.dispatchTarget ? botTarget(normalizeTarget(input.dispatchTarget, scope, "dispatchTarget")) : null;
      taskPatch.dispatchTarget = target ? JSON.stringify(target) : null;
    }
  }
  const at = now();
  // 执行器、派活默认住在对话任务上，改了也算改了这个 Bot：更新时间一起动。三张表同一笔事务。
  if (patch.name) taskPatch.title = patch.name;
  if (Object.keys(patch).length || Object.keys(taskPatch).length) {
    await db.transaction(async (transaction) => {
      await transaction.update(bots).set({ ...patch, updatedAt: at }).where(eq(bots.id, row.id));
      if (patch.name) await transaction.update(projects).set({ name: patch.name }).where(eq(projects.id, row.projectId));
      if (Object.keys(taskPatch).length) await transaction.update(tasks).set({ ...taskPatch, updatedAt: at }).where(eq(tasks.id, row.taskId));
    }, { behavior: "immediate" });
  }
  await invalidateBotIndex();
  if (Object.keys(taskPatch).length) await publishTaskUpdated(row.taskId);
  // 暂停 / 恢复改的是待发送消息的等待原因：已经打开的托盘重拉。
  if (patch.paused !== undefined) await republishWaitsOf([row.taskId]);
  publishBotsChanged(row);
  return (await db.select().from(bots).where(eq(bots.id, row.id)))[0]!;
}

function botName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > BOT_NAME_MAX) throw new BotInputError(`名字限 1–${BOT_NAME_MAX} 字`);
  return name;
}

function botPersona(value: unknown): string {
  if (typeof value !== "string") throw new BotInputError("人设要是一段文字");
  const persona = value.trim();
  if (persona.length > BOT_PERSONA_MAX) throw new BotInputError(`人设限 ${BOT_PERSONA_MAX} 字`);
  return persona;
}

async function botAvatar(actor: Actor, value: unknown): Promise<BotAvatar> {
  const avatar = parseBotAvatar(value);
  if (!avatar) throw new BotInputError("头像要么是 {kind:\"seed\",seed}，要么是 {kind:\"upload\",file}（先 POST /uploads）");
  if (avatar.kind === "upload") {
    if (!/\.(png|jpe?g|gif|webp|svg)$/i.test(avatar.file)) throw new BotInputError("头像只收图片");
    if (!existsSync(join(UPLOADS_DIR, avatar.file)) || !(await canReadUpload(actor, avatar.file))) throw new BotInputError("头像文件不存在");
  }
  return avatar;
}

/** 可见项目：null = 全部；数组里只留真实存在的普通项目 id（以主人权限为上限由运行时裁，见 bot/scope.ts）。 */
async function botProjects(value: unknown): Promise<string[] | null> {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new BotInputError("visibleProjectIds 要么是 null（全部），要么是项目 id 数组");
  const known = new Set((await db.select({ id: projects.id, botId: projects.botId }).from(projects))
    .filter((row) => !row.botId).map((row) => row.id));
  return [...new Set(value as string[])].filter((projectId) => known.has(projectId));
}

function botTarget(target: ReturnType<typeof normalizeTarget>): DispatchRunTarget | null {
  if (target && "error" in target) throw new BotInputError(target.error);
  return target;
}

function botExecutor(target: ReturnType<typeof normalizeTarget>): DispatchRunTarget | null {
  const executor = botTarget(target);
  if (executor && !BOT_AGENT_TYPES.includes(executor.agentType)) throw new BotInputError(BOT_AGENT_REFUSAL);
  return executor;
}
