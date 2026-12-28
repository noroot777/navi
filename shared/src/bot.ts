// Bot 的形状与上限（docs/bots.md）。服务端实现在 server/src/bot/。
import type { AgentType, TaskStatus } from "./index.ts";
import type { DispatchRunTarget } from "./dispatch-target.ts";
import type { RetroDecision, RetroEvent, RetroProjectRef, RetroTaskRef } from "./retro.ts";

export const BOT_NAME_MAX = 40;

/** Bot 自己能用的执行器：只读沙箱只在这几个上接好了（server/src/executors/write-confine.ts、agy-confine.ts）。派出去的任务不受此限。 */
export const BOT_AGENT_TYPES: readonly AgentType[] = ["claude", "codex", "antigravity"];
const WINDOWS_BOT_AGENT_TYPES: readonly AgentType[] = ["claude"];
/** 这台机器上 Bot 能用的那几个。`platform` 是跑 Navi 的那台的 `process.platform`；Windows 上只有 claude 关得住（write-confine.ts）。 */
export const botAgentTypes = (platform: string | undefined): readonly AgentType[] => platform === "win32" ? WINDOWS_BOT_AGENT_TYPES : BOT_AGENT_TYPES;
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
  /** 对话那条任务此刻的状态。列表接口不给这条任务，窄栏的「在干活」从这里起头，之后跟 SSE 的 task.status 走。 */
  conversationStatus: TaskStatus;
  /**
   * Bot 最后一次说完一轮的时刻（回合账收口那一刻，server/src/bot/store.ts）；还没说过话是 null。窄栏头像的「还没看」
   * 拿它跟已读记录比（web/src/bot/botUnread.ts）。不用对话任务的 updatedAt：改名、换执行器也会推动它。
   */
  lastReplyAt: string | null;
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

/** 任务是哪个 Bot 派的（tasks.dispatched_by 指向 Bot 的对话）。Bot 删了照样有，带 deleted（server bot/source.ts 读墓碑）。 */
export interface BotSource {
  botId: string;
  name: string;
  avatar: BotAvatar;
  /** 多人模式下主人的名字；自用模式 null。 */
  ownerName: string | null;
  /** 「某某的 Bot · 名字」（多人）/「Bot · 名字」（自用）。 */
  label: string;
  /** 这个 Bot 已经删了：名字、头像是删时留下的，界面灰显、不再进得去。 */
  deleted?: true;
}

/** 对话里最后说的一句（GET /bots/:id/last-line，Bot 侧栏对话入口那一行）；还没说过话为 null。 */
export interface BotLastLine {
  speaker: "user" | "bot";
  text: string;
  at: string;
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

// ── 对话上下文（docs/bots.md §2，服务端 server/src/bot/context-*.ts）──

/** 上下文切口：压缩 = 较早对话折进摘要；清空 = 从零开始（记忆、账本、派过的任务都还在）。完整记录都不动。 */
export type BotContextCutKind = "compact" | "clear";
/** 谁让它切的：上下文快满时 Navi 自动压缩 / 用户手动。 */
export type BotContextTrigger = "auto" | "manual";

/** 手动压缩附的那句重点，最多这么长。 */
export const BOT_COMPACT_FOCUS_MAX = 200;

/** 摘要的固定栏目，顺序即输出顺序。 */
export const BOT_SUMMARY_SECTIONS = ["目标", "未交代完的事", "进行中", "已定决定", "关键编号"] as const;

/** `GET /bots/:id/context`：模型这会儿看到的上下文是什么样。 */
export interface BotContextView {
  /** 正在压缩（自动或手动）。下一轮会等它做完再开始。 */
  compacting: boolean;
  /** 模型看得到的压缩摘要；null = 还没压缩过，或清空之后还没再压缩。 */
  summary: { text: string; at: string; trigger: BotContextTrigger } | null;
  /** 最近一刀。 */
  lastCut: { kind: BotContextCutKind; trigger: BotContextTrigger; at: string; focus: string | null } | null;
  /** 最近一轮报上来的上下文水位；没采到为 null。ratio 到 0.85 自动压缩。 */
  usage: { used: number; window: number | null; ratio: number | null } | null;
  /**
   * 最近一次压缩没成功（之后成功一次就清掉），历史没被改动；没有的话，再看有没有切口（压缩或清空）落了库、
   * 对话里的分隔线却没写上（`error` 里写明，记在切口上，重启不丢，下一轮开始前补写）。
   */
  failure: { at: string; trigger: BotContextTrigger; error: string } | null;
}

/**
 * 压缩 / 清空上下文的结果（`POST /bots/:id/context/*`，以及在 Bot 对话框里打 `/compact`、`/clear`、`/new` 时
 * `POST /tasks/:id/reply` 的返回）。这是一个本地操作，**没有任何话发给模型**：页面照 `text` 提示一句，不把命令画成
 * 一条用户消息。压缩在后台做（`pending`），做完对话里出一条细线；清空当场做完。
 */
export interface BotContextCommandResult {
  started: false;
  contextCommand: BotContextCutKind;
  pending: boolean;
  text: string;
}

/** 搜聊天记录（`GET /bots/:id/history?q=`，Bot 自己用 MCP 的 search_conversation）命中的一段。 */
export interface BotHistoryHit {
  at: string | null;
  speaker: "user" | "bot" | "system";
  /** 命中处前后的片段。 */
  snippet: string;
  /**
   * 还没被折进摘要、也没被清空（false = 只剩完整记录里有）。不保证此刻原样摆在模型眼前：新起上下文时原话按预算
   * 只带最近一段，更早的要靠搜。
   */
  inContext: boolean;
  /**
   * 这一段的出处：哪条会话、第几条记录（老记录没有号）、哪一回合。页面按它落回那一句，不按时刻猜（挨得近的两句
   * 分不开）。只有主人那条接口带；Bot 自己搜（search_conversation）用不上，不带。
   */
  record?: { sessionId: string; seq: number | null; turnStartedAt: string | null };
}
