// Bot 的形状与上限（docs/bots.md）。服务端实现在 server/src/bot/。
import type { AgentType } from "./index.ts";
import type { DispatchRunTarget } from "./dispatch-target.ts";
import type { RetroDecision, RetroEvent, RetroProjectRef, RetroTaskRef } from "./retro.ts";

export const BOT_NAME_MAX = 40;
export const BOT_PERSONA_MAX = 800;

/**
 * 头像：生成的（前端按 seed 画 DiceBear Notionists）或上传的（`POST /uploads` 回来的文件名，
 * 读法同附件 `GET /uploads/:file`）。
 */
export type BotAvatar = { kind: "seed"; seed: string } | { kind: "upload"; file: string };

/** Bot 自身用哪个执行器：同回复框那颗三段胶囊，和对话任务上的那几列是同一份值。 */
export type BotRunTarget = DispatchRunTarget;

export interface BotView {
  id: string;
  name: string;
  avatar: BotAvatar;
  persona: string;
  /** Bot 自己的执行器（= 对话任务的 agentType / executorId / model / reasoningEffort）。 */
  executor: { agentType: AgentType | null; executorId: string | null; model: string | null; reasoningEffort: string | null };
  /** 派活默认交给谁；null = 没设，交给目标项目自己的默认。 */
  dispatchTarget: DispatchRunTarget | null;
  /** null = 全部可见项目（含之后新建的）。 */
  visibleProjectIds: string[] | null;
  paused: boolean;
  ownerUserId: string | null;
  /** 对话就是这条任务：会话、回合、待发送消息、停止都走任务那一套接口。 */
  taskId: string;
  homeDir: string;
  createdAt: string;
  updatedAt: string;
}

export interface BotCreateInput {
  name: string;
  avatar?: BotAvatar;
  persona?: string;
  executor?: Partial<BotView["executor"]>;
  dispatchTarget?: DispatchRunTarget | null;
  visibleProjectIds?: string[] | null;
}

export type BotPatchInput = Partial<BotCreateInput> & { paused?: boolean };

const SEED_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** 一批头像种子（「换一批」就是再要一批）。随机源由调用方给，测试可以钉死。 */
export function botAvatarSeeds(count: number, random: () => number = Math.random): string[] {
  return Array.from({ length: count }, () =>
    Array.from({ length: 10 }, () => SEED_ALPHABET[Math.floor(random() * SEED_ALPHABET.length)]).join(""));
}

/** 头像值的形状校验；不对给 null。上传的文件名只认 basename，别的交给服务端核对归属。 */
export function parseBotAvatar(value: unknown): BotAvatar | null {
  const raw = value as Partial<{ kind: string; seed: unknown; file: unknown }> | null;
  if (!raw || typeof raw !== "object") return null;
  if (raw.kind === "seed" && typeof raw.seed === "string" && raw.seed.trim() && raw.seed.length <= 64) {
    return { kind: "seed", seed: raw.seed.trim() };
  }
  if (raw.kind === "upload" && typeof raw.file === "string" && /^[^/\\]+$/.test(raw.file) && raw.file !== ".." && raw.file !== ".") {
    return { kind: "upload", file: raw.file };
  }
  return null;
}

/**
 * 派出的任务回来叫醒 Bot 的那条待发送消息的来源标记（docs/bots.md §4）。它是系统唤醒：Bot 暂停时等着，
 * 用户自己说的话排在它前面（server/src/pending-verdict.ts `botAutoWake`、pending-monitor-batch.ts 的排序）。
 */
export const BOT_WAKE_ORIGIN = "bot-wake";

/**
 * 那条消息在托盘里存的正文：只有这一句，不带任何项目的内容。真正的回报一件一行另存，送进对话的那一刻才按 Bot
 * 这一轮看得见的项目展开（server/src/bot/wake.ts）—— 托盘列表、取消时抄进时间线的原文、别的读正文的地方都只读得到这句。
 */
export const BOT_WAKE_PLACEHOLDER = "【派出的任务有了结果】送进对话时按 Bot 这一轮看得见的项目展开。";

/**
 * Bot 的账本（docs/bots.md §6）：Navi 按事件自动记，不靠模型写。
 *  dispatched 派了一条任务 · done / failed / question 派出的任务完成、失败、提问 · reviewed 派出的任务的审查给了最终结论 ·
 *  answered 替那条任务答了提问（代答，或转达用户在 Bot 对话里给的答复）· retried 把失败的任务重派了一次 ·
 *  memory_added / memory_updated / memory_deleted 记忆增改删 · schedule_ran 定时到点送进了对话
 */
export const BOT_LEDGER_KINDS = [
  "dispatched", "done", "failed", "question", "reviewed", "answered", "retried",
  "memory_added", "memory_updated", "memory_deleted", "schedule_ran",
] as const;
export type BotLedgerKind = typeof BOT_LEDGER_KINDS[number];

export interface BotLedgerEntry {
  id: string;
  botId: string;
  kind: BotLedgerKind;
  /** 本机时区的日期 YYYY-MM-DD，「按天查」认的就是它。 */
  day: string;
  at: string;
  /** 关于哪条任务（派出去的那条）；记忆、定时没有。 */
  taskId: string | null;
  projectId: string | null;
  /** 一句话：派的是什么、答了什么、记了什么。 */
  summary: string;
}

/** 任务是哪个 Bot 派的（tasks.dispatched_by 指向 Bot 的对话）。Bot 删了就没有这一项，界面据此灰显来源。 */
export interface BotSource {
  botId: string;
  name: string;
  avatar: BotAvatar;
  /** 多人模式下主人的名字；自用模式 null。 */
  ownerName: string | null;
  /** 「某某的 Bot · 名字」（多人）/「Bot · 名字」（自用）。 */
  label: string;
}

/** 前端按天列 Bot 派过的任务（GET /bots/:id/dispatched）。 */
export interface BotDispatchedDay<T> {
  day: string;
  tasks: T[];
}

/** YYYY-MM-DD，而且是日历上真有的那一天（2 月 30 日、13 月不算）。 */
export function isLedgerDay(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number) as [number, number, number];
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

/**
 * Bot 回答里提到一条任务的写法（docs/bots.md §6「回答里提到的任务都是可点的任务卡片」）：`[[task:<任务 id>]]`。
 * 前端按 `splitBotTaskRefs` 切开，任务那一段画成卡片（标题、状态、所在项目现读），其余照 markdown 渲染。
 */
export const botTaskRef = (taskId: string) => `[[task:${taskId}]]`;

const TASK_REF = /\[\[task:([A-Za-z0-9_-]{1,64})\]\]/g;

export type BotTextPart = { kind: "text"; text: string } | { kind: "task"; taskId: string };

export function splitBotTaskRefs(text: string): BotTextPart[] {
  const parts: BotTextPart[] = [];
  let last = 0;
  for (const match of text.matchAll(TASK_REF)) {
    if (match.index > last) parts.push({ kind: "text", text: text.slice(last, match.index) });
    parts.push({ kind: "task", taskId: match[1]! });
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push({ kind: "text", text: text.slice(last) });
  return parts;
}

/** 回顾还没整理完的那一天退回来的任务（GET /bot-turn/retro 的 `fallback`）。 */
export interface BotRetroFallbackTask {
  id: string;
  title: string;
  status: string;
  projectId: string;
  projectName: string;
  /** 那天这条任务最后一次有动静（回合收尾或建出来）的时刻。 */
  lastActiveAt: string;
}

/**
 * Bot 查工作回顾（GET /bot-turn/retro）：跟 /retro/events、/retro/decisions 同一份数据，范围是 Bot 这一轮看得见的项目。
 * 整理完了的日子给事和关键决策；还没整理完的日子（`pendingDays`）不给半截的回顾，退回那天的任务列表（`fallback`），
 * `note` 写明这一点。
 */
export interface BotRetroResult {
  since: string;
  until: string;
  /** 整理完了、下面的事和决策覆盖到的日子。 */
  readyDays: string[];
  /** 还没整理完的日子（有回合没整理、当天还没收口、正在重新整理）。 */
  pendingDays: string[];
  note: string | null;
  events: RetroEvent[];
  decisions: RetroDecision[];
  /** 事和决策里挂着的任务。 */
  tasks: Record<string, RetroTaskRef>;
  projects: RetroProjectRef[];
  /** 事太多只给了最近的一批。 */
  truncated: boolean;
  fallback: { day: string; tasks: BotRetroFallbackTask[]; truncated: boolean }[];
}
