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
