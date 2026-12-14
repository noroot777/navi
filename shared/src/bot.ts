// Bot 的形状与上限（docs/bots.md）。服务端实现在 server/src/bot/。
import type { AgentType, TaskStatus } from "./index.ts";
import type { DispatchRunTarget } from "./dispatch-target.ts";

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
  /** 对话那条任务此刻的状态。列表接口不给这条任务，窄栏的「在干活」从这里起头，之后跟 SSE 的 task.status 走。 */
  conversationStatus: TaskStatus;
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
}
