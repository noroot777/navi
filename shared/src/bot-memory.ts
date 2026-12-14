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
  /** 这条现在是哪一版。手动改、删要带上看到的那一版，之后被别人改过就拒（409，带回最新的）。 */
  version: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * 一条记忆在一次改动前后的样子；null = 那时还不存在（或新增已被撤销）。来源跟着快照走：撤销把内容倒回去时
 * 来源一起倒回去，不然恢复出来的那条就点不回原来那句话了。
 */
export type BotMemoryState = { text: string; status: Exclude<BotMemoryStatus, "retracted">; source: BotMemorySource | null } | null;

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
  /** 这一次现在还算不算数：没被撤销，或者撤销它的那一次又被撤销了（按整条撤销链算）。 */
  effective: boolean;
}

export interface BotMemoryBook {
  items: BotMemoryView[];
  count: number;
  limit: number;
  /** 最近一次整理（自动或手动）的结果；这次启动以来还没整理过为 null。 */
  lastTidy: BotMemoryTidyResult | null;
}

/** 一次整理的结果：做了几个操作、拒了几个，模型没跑成时 `error` 是原因。 */
export interface BotMemoryTidyResult {
  at: string;
  applied: number;
  rejected: number;
  error: string | null;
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
  | { action: "edit"; no: number; text: string; was?: string }
  | { action: "delete"; no: number; reason?: string; was?: string };

/** 规整一句记忆：去首尾空白、连续空白并成一个。 */
export function normalizeMemoryText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** 按字符数算（中文一个字算一个），跟上限同一个口径。 */
export function memoryTextLength(value: string): number {
  return [...value].length;
}

// 句界：句末标点（可以跟着闭引号、闭括号）后面还有字，就是不止一句。
//  · 中文句号、问号、叹号：后面还有任何字都算，隔不隔空白都一样（「喜欢茶。”也喜欢猫」「喜欢茶。 也喜欢猫」）；
//  · 英文句点、问号、叹号：后面隔空白还有字才算 —— 版本号、网址、文件名里的点不是句界；常见缩写（e.g. / Mr.）放过；
//  · 英文问号、叹号直接接中文（「好!再见」）也算。
//  闭引号、闭括号前后夹着空白、连着几个句末标点（「真的吗？！」）也还是同一句的结尾，所以「下一句」要从一个
//  既不是闭合符号、也不是句末标点的字算起。
const CLOSER_CHARS = `"'”’」』）)\\]`;
const CLOSERS = `(?:\\s*[${CLOSER_CHARS}])*`;
const NEXT = `[^\\s${CLOSER_CHARS}。！？.!?]`;
const SENTENCE_BREAKS = [
  new RegExp(`[。！？]+${CLOSERS}\\s*${NEXT}`),
  new RegExp(`(?<!\\b(?:e\\.g|i\\.e|etc|vs|Mr|Mrs|Ms|Dr|St|Inc|No))[.!?]+${CLOSERS}\\s+${NEXT}`, "i"),
  new RegExp(`[!?]+${CLOSERS}(?=[\\u3400-\\u9fff])`),
];

/** 是不是不止一句（换行也算）。 */
export function hasSentenceBreak(value: string): boolean {
  if (/\n/.test(value.trim())) return true;
  const text = normalizeMemoryText(value);
  return SENTENCE_BREAKS.some((pattern) => pattern.test(text));
}

/** 文字本身合不合格：空、超长、不止一句。返回拒绝原因，合格返回 null。所有写入路径（Bot、用户、整理）共用。 */
export function memoryTextProblem(value: string): string | null {
  const text = normalizeMemoryText(value);
  if (!text) return "记忆不能是空的";
  const length = memoryTextLength(text);
  if (length > BOT_MEMORY_TEXT_MAX) return `一条记忆最多 ${BOT_MEMORY_TEXT_MAX} 字，这句 ${length} 字：拆开或写得更短`;
  if (hasSentenceBreak(value)) return "一条记忆只写一句话：多件事分成几条";
  return null;
}
