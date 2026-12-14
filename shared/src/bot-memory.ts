// Bot 的记忆（docs/bots.md §3）：形状、上限、单条文字的规整。服务端实现在 server/src/bot/memory-*.ts。

/** 一条记忆 = 一句话，最多这么多字（按 Unicode 字符数）。 */
export const BOT_MEMORY_TEXT_MAX = 60;
/** 每个 Bot 最多这么多条；满了只能先合并或删除。 */
export const BOT_MEMORY_LIMIT = 40;
/** 到这个数就算「快满」，Navi 自动整理一次（只合并 / 删除，一次最多动四分之一）。 */
export const BOT_MEMORY_TIDY_AT = 34;

/** active = 在本子里；archived = 删掉了、进了归档（可撤销回来）；retracted = 新增被撤销，只在历史里看得到。 */
export type BotMemoryStatus = "active" | "archived" | "retracted";

/** 谁改的：Bot 自己用「记住」工具、用户手动、Navi 快满时整理。 */
export type BotMemoryActor = "bot" | "user" | "tidy";

export type BotMemoryOp = "add" | "edit" | "delete" | "merge" | "undo";

/**
 * 引起这次改动的那句对话：对话任务上的哪条会话、哪个回合（同 RecordIdentity 的 `turnStartedAt`），
 * 那个回合开头那条记录的号（`seq`，页面据此滚到那句话）和原话摘录。老会话没有号时 `seq` 为 null。
 */
export interface BotMemorySource {
  sessionId: string;
  turnStartedAt: string;
  seq: number | null;
  quote: string | null;
}

export interface BotMemoryView {
  id: string;
  /** 本 Bot 内的短编号（#n），Bot 的「记住」工具按它指代。 */
  no: number;
  text: string;
  status: BotMemoryStatus;
  /** 让它变成现在这句话的那一次改动的来源；用户手动写的、整理合并的为 null。 */
  source: BotMemorySource | null;
  createdAt: string;
  updatedAt: string;
}

/** 一条记忆在一次改动前后的样子；null = 那时还不存在（或新增已被撤销）。 */
export type BotMemoryState = { text: string; status: Exclude<BotMemoryStatus, "retracted"> } | null;

export interface BotMemoryChangeView {
  id: string;
  op: BotMemoryOp;
  actor: BotMemoryActor;
  at: string;
  source: BotMemorySource | null;
  /** 整理给的理由、Bot 删除时说的原因。 */
  reason: string | null;
  entries: { memoryId: string; no: number; before: BotMemoryState; after: BotMemoryState }[];
  /** 这一次是撤销哪一次。 */
  undoOf: string | null;
  /** 这一次已经被哪一次撤销了。 */
  undoneBy: string | null;
}

export interface BotMemoryBook {
  items: BotMemoryView[];
  count: number;
  limit: number;
}

/** 一个回合里记忆动了几条（回复下面那行淡字「记住了 N 条」）。已撤销的改动不算。 */
export interface BotMemoryTurnSummary {
  sessionId: string;
  turnStartedAt: string;
  seq: number | null;
  /** 新记下的条数。 */
  added: number;
  /** 改写、合并、删除的条数。 */
  changed: number;
}

/** Bot 的「记住」工具（POST /tasks/<对话>/memory）。 */
export type BotRememberInput =
  | { action: "add"; text: string; unrelatedTo?: number[] }
  | { action: "edit"; no: number; text: string }
  | { action: "delete"; no: number; reason?: string };

/** 规整一句记忆：去首尾空白、连续空白并成一个。 */
export function normalizeMemoryText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** 按字符数算（中文一个字算一个），跟上限同一个口径。 */
export function memoryTextLength(value: string): number {
  return [...value].length;
}

/** 文字本身合不合格：空、超长、不止一句。返回拒绝原因，合格返回 null。 */
export function memoryTextProblem(value: string): string | null {
  const text = normalizeMemoryText(value);
  if (!text) return "记忆不能是空的";
  const length = memoryTextLength(text);
  if (length > BOT_MEMORY_TEXT_MAX) return `一条记忆最多 ${BOT_MEMORY_TEXT_MAX} 字，这句 ${length} 字：拆开或写得更短`;
  if (/\n/.test(value.trim()) || /[。！？][^。！？」』）)"']/.test(text)) return "一条记忆只写一句话：多件事分成几条";
  return null;
}
