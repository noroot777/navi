// 「哪些项目 / 任务是 Bot 的」——隐藏项目要从所有列表里摘掉、Bot 的回合凭证要换一套可见性，判据都在这。
//
// 读得很频繁（每次列项目、列任务、每条 SSE、每个 agent 请求），写只发生在建 / 删 Bot（bot/store.ts），
// 而且都在本进程里，所以整张表缓存在内存里，写完当场作废。
import type { AgentType } from "@navi/shared";
import { botAgentTypes } from "@navi/shared/bot";
import { isAccountHolder, ownerIdOf, type Actor } from "../auth/context.js";
import { db } from "../db/index.js";
import { bots } from "../db/schema.js";
import { CODEX_ROOT_REFUSAL, CODEX_WINDOWS_REFUSAL } from "../executors/write-confine.js";

export type BotRow = typeof bots.$inferSelect;

export const BOT_AGENT_REFUSAL = "Bot 目前只能用 claude、codex 或 antigravity：只读沙箱只在这几个执行器上接好了。";

/** Bot 自己用这个执行器行不行；不行给原因，行给 null。 */
export function botAgentRefusal(agent: AgentType, platform: NodeJS.Platform = process.platform, root = process.getuid?.() === 0): string | null {
  if (agent === "codex" && platform === "linux" && root) return CODEX_ROOT_REFUSAL;
  if (botAgentTypes(platform).includes(agent)) return null;
  if (platform !== "win32") return BOT_AGENT_REFUSAL;
  return agent === "codex" ? CODEX_WINDOWS_REFUSAL : "Windows 上 Bot 目前只能用 claude：别的执行器在 Windows 上没有验证过的只读沙箱。";
}

/**
 * 托管服务由 Navi 代跑，不在 Bot 的只读沙箱里，在创建层就拒（task-runtime-service.ts `startDevelopmentService`）。
 * 同样由 Navi 代跑的哨兵套了沙箱，可以起（bot/monitor.ts）。
 */
export const BOT_SERVICE_REFUSAL = "Bot 不能起托管服务：那个进程不在 Bot 的只读沙箱里。要起预览就派一条任务。";

/** Bot 的隐藏项目里只有对话那一条任务（bot/store.ts）。task-store.ts `createTasks` 在共同写入层守着。 */
export const BOT_PROJECT_TASK_REFUSAL = "这是 Bot 的隐藏项目，里面只有它的对话，不能另建任务。";

type BotIndex = { byProject: Map<string, BotRow>; byTask: Map<string, BotRow>; byId: Map<string, BotRow> };

let index: Promise<BotIndex> | null = null;
/** 最近一次读到的那份，给只能同步判的地方用（SSE 过滤，auth/event-filter.ts）。 */
let snapshot: BotIndex | null = null;

function load() {
  index ??= db.select().from(bots).then((rows) => {
    snapshot = {
      byProject: new Map(rows.map((row) => [row.projectId, row] as const)),
      byTask: new Map(rows.map((row) => [row.taskId, row] as const)),
      byId: new Map(rows.map((row) => [row.id, row] as const)),
    };
    return snapshot;
  }).catch((error) => {
    index = null;
    throw error;
  });
  return index;
}

/** Bot 行有增删改之后调。当场重读：同步快照得在这个 Bot 的头一条事件广播之前就认得它，写的一方 await 它。 */
export async function invalidateBotIndex(): Promise<void> {
  index = null;
  await load();
}

/**
 * 建 Bot 那一笔事务提交的同一刻调（bot/store.ts）：同步把它记进快照，紧接着广播的那几条事件就已经按 Bot 私有过滤。
 * 下一次异步读照常从库里重读。
 */
export function noteBotCreated(row: BotRow): void {
  index = null;
  snapshot?.byProject.set(row.projectId, row);
  snapshot?.byTask.set(row.taskId, row);
  snapshot?.byId.set(row.id, row);
}

/** 让同步快照就绪（只会读一次库）。按同步判据排序之前先等它（pending-monitor-batch.ts `pendingMessageOrder`）。 */
export async function loadBotIndex(): Promise<void> {
  await load();
}

/** 同步版：快照里有就给。调用方先 await 过任何一个异步查询（快照就绪）再用。 */
export function botOfTaskNow(taskId: string): BotRow | null {
  return snapshot?.byTask.get(taskId) ?? null;
}

export function botOfProjectNow(projectId: string): BotRow | null {
  return snapshot?.byProject.get(projectId) ?? null;
}

export async function botById(id: string): Promise<BotRow | null> {
  return (await load()).byId.get(id) ?? null;
}

export async function botOfProject(projectId: string): Promise<BotRow | null> {
  return (await load()).byProject.get(projectId) ?? null;
}

export async function botOfTask(taskId: string | null | undefined): Promise<BotRow | null> {
  return taskId ? (await load()).byTask.get(taskId) ?? null : null;
}

/** 全部 Bot 的隐藏项目。 */
export async function botProjectIds(): Promise<Set<string>> {
  return new Set((await load()).byProject.keys());
}

/** 账号本人名下的这个 Bot（docs/bots.md §8：私有，别人一律当不存在；回合凭证、飞书转述都不算本人）。 */
export async function ownBot(actor: Actor, botId: string): Promise<BotRow | null> {
  const row = await botById(botId);
  return row && isAccountHolder(actor) && row.ownerUserId === ownerIdOf(actor) ? row : null;
}

/** 这一次请求是不是某个 Bot 的回合凭证；是就给那个 Bot。 */
export async function botOfActor(actor: Actor): Promise<BotRow | null> {
  return actor.kind === "agent" ? botOfTask(actor.taskId) : null;
}

/** 列表面统一用它摘掉隐藏项目（以及挂在隐藏项目上的行）。 */
export async function withoutBotProjects<T>(rows: T[], projectIdOf: (row: T) => string): Promise<T[]> {
  const hidden = await botProjectIds();
  return hidden.size ? rows.filter((row) => !hidden.has(projectIdOf(row))) : rows;
}

/** 这个人名下的 Bot（多人模式下 Bot 私有，只有主人看得见）。 */
export async function botsOwnedBy(ownerUserId: string | null): Promise<BotRow[]> {
  return [...(await load()).byId.values()].filter((row) => row.ownerUserId === ownerUserId);
}
