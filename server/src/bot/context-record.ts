// Bot 对话的完整记录（docs/bots.md §2「完整记录永远保留」）：上下文管理和「搜自己的聊天记录」都从这里读。
//
// 对话是一条任务，名下可以有好几条会话行（换过执行器就多一条，bot/store.ts），每条一份 .md 正文 + 一份
// trace。这里把它们按时间并成一条：谁说的、什么时候、说了什么；Bot 那几段再挂上这一回合用过的工具（一句
// 一条，trace 里只记了调用，从来没有工具返回的内容 —— 这正是瘦身后模型该看到的样子）。
//
// 只收「说过的话」（同 history-reseed.ts 的口径）：真人与后端代发的输入、哨兵的自动输入、Bot 的回复、说给它听的
// 系统注记。时间线旁注（含压缩 / 清空那条细线）和结算说明不在模型的上下文里，不收。被用户删掉的消息
// parseSessionOutput 默认就不给。
import { readFile } from "node:fs/promises";
import { eq } from "drizzle-orm";
import { parseSessionOutput, type ConvSeg } from "@navi/shared/session-output";
import { db } from "../db/index.js";
import { sessions } from "../db/schema.js";
import { parseSessionTrace, readableRunPath, sessionTracePath, sessionTranscriptPath } from "../transcript.js";
import { isDiagnosticSession } from "../turn-failure.js";

export type Speaker = "user" | "bot" | "system";

export interface ConversationEntry {
  /** 排序用的时刻（老记录缺时刻的沿用前一段的）。 */
  at: string;
  speaker: Speaker;
  /** 上下文里的称呼：用户 / 你 / 系统 / 哨兵自动输入 / 系统（代用户发送）。 */
  label: string;
  text: string;
  /** 这一回合用过的工具，一句一条（只有 Bot 的段有）。 */
  tools: string[];
  sessionId: string;
  turnStartedAt: string | null;
  /** 这一段在会话里的记录号（页面上那颗气泡的身份，见 shared session-output RecordIdentity）；老记录没有。 */
  seq: number | null;
}

/** 一段 Bot 回复最多列几个工具：再多的只报个数。 */
const TOOLS_SHOWN = 12;
const TOOL_LINE_MAX = 120;

function speakerOf(seg: ConvSeg): { speaker: Speaker; label: string } | null {
  if (seg.kind === "agent") return { speaker: "bot", label: "你" };
  if (seg.kind === "system") return seg.aside || seg.level === "notice" ? null : { speaker: "system", label: "系统" };
  if (seg.monitorWake) return { speaker: "system", label: "哨兵自动输入" };
  return seg.bySystem ? { speaker: "system", label: "系统（代用户发送）" } : { speaker: "user", label: "用户" };
}

/** 一份会话记录的原文；还没有这个文件给空串。 */
export async function readOptional(path: string): Promise<string> {
  return readFile(readableRunPath(path), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
}

function toolLine(name: string, detail: string | undefined): string {
  const line = `${name}${detail ? ` ${detail.replace(/\s+/g, " ").trim()}` : ""}`;
  return line.length > TOOL_LINE_MAX ? `${line.slice(0, TOOL_LINE_MAX - 1)}…` : line;
}

/** 一条会话行的记录：正文按段、Bot 的同一回合并成一段，工具挂在那一回合最后一段上。 */
export async function readSessionEntries(taskId: string, sessionId: string): Promise<ConversationEntry[]> {
  const [markdown, trace] = await Promise.all([
    readOptional(sessionTranscriptPath(taskId, sessionId)),
    readOptional(sessionTracePath(taskId, sessionId)),
  ]);
  const entries: ConversationEntry[] = [];
  let lastAt = "";
  for (const seg of parseSessionOutput(markdown)) {
    const who = speakerOf(seg);
    const text = seg.text.trim();
    const turnStartedAt = seg.turnStartedAt ?? null;
    const at = seg.at ?? turnStartedAt ?? lastAt;
    if (at) lastAt = at;
    if (!who || !text) continue;
    const previous = entries.at(-1);
    // 一回合的正文被旁注劈成几段时并回一段（同一回合 = 同一个起点；老记录没有起点就按相邻并）。
    if (who.speaker === "bot" && previous?.speaker === "bot" && previous.sessionId === sessionId && previous.turnStartedAt === turnStartedAt) {
      previous.text = `${previous.text}\n\n${text}`;
      continue;
    }
    entries.push({ at, ...who, text, tools: [], sessionId, turnStartedAt, seq: typeof seg.seq === "number" ? seg.seq : null });
  }
  const tools = new Map<string, string[]>();
  for (const entry of parseSessionTrace(trace)) {
    if (entry.event.kind !== "tool") continue;
    const list = tools.get(entry.turnStartedAt) ?? [];
    list.push(toolLine(entry.event.name, entry.event.detail));
    tools.set(entry.turnStartedAt, list);
  }
  for (const [turnStartedAt, list] of tools) {
    const shown = list.length > TOOLS_SHOWN ? [...list.slice(0, TOOLS_SHOWN), `……另有 ${list.length - TOOLS_SHOWN} 次`] : list;
    const owner = entries.findLast((entry) => entry.speaker === "bot" && entry.turnStartedAt === turnStartedAt);
    if (owner) owner.tools = shown;
    // 只调了工具、一个字没说的回合（被停、出错）：照样留一段，模型才知道那一轮看过什么。
    else entries.push({ at: turnStartedAt, speaker: "bot", label: "你", text: "", tools: shown, sessionId, turnStartedAt, seq: null });
  }
  return entries;
}

/**
 * 对话里最后说的一句（用户或 Bot，系统送来的不算）。按说话时刻跨会话行比，不按会话行的先后：换过执行器再换回来时，
 * 接着说话的是先开的那一行（turn-session-pick.ts 会续回旧会话），按开始时刻挑就会拿到另一位更早的话。
 */
export async function lastConversationLine(taskId: string): Promise<{ speaker: "user" | "bot"; text: string; at: string } | null> {
  const rows = (await db.select().from(sessions).where(eq(sessions.taskId, taskId)))
    .filter((row) => !isDiagnosticSession(row));
  const lasts = await Promise.all(rows.map(async (row) =>
    (await readSessionEntries(taskId, row.id)).findLast((item) => item.speaker !== "system" && item.text.trim())));
  const entry = lasts.reduce<ConversationEntry | undefined>((best, item) => item && (!best || item.at > best.at) ? item : best, undefined);
  return entry ? { speaker: entry.speaker === "user" ? "user" : "bot", text: entry.text, at: entry.at } : null;
}

/** 整条对话（全部会话行）按时间排好。 */
export async function readConversation(taskId: string): Promise<ConversationEntry[]> {
  const rows = (await db.select().from(sessions).where(eq(sessions.taskId, taskId)))
    .filter((row) => !isDiagnosticSession(row))
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const all = (await Promise.all(rows.map((row) => readSessionEntries(taskId, row.id)))).flat();
  // 稳定排序：同一时刻的按会话行、行内顺序不动。
  return all.map((entry, index) => ({ entry, index }))
    .sort((a, b) => a.entry.at.localeCompare(b.entry.at) || a.index - b.index)
    .map(({ entry }) => entry);
}

// 不同 CLI 没有统一的分词器：ASCII 约 3 字符一个 token，其余按 UTF-8 约 2 字节一个（同 chat/context-format.ts）。
export function estimateTokens(text: string): number {
  const ascii = text.match(/[\x00-\x7f]/gu)?.length ?? 0;
  return Math.ceil(ascii / 3 + (Buffer.byteLength(text, "utf8") - ascii) / 2);
}

/** 超过 `maxTokens` 就掐头留尾、中间换一句省略说明（按每字最多 2 token 算，掐完一定不超）。原文在聊天记录里。 */
export function clipTokens(text: string, maxTokens: number): string {
  if (estimateTokens(text) <= maxTokens) return text;
  const chars = Math.max(1, Math.floor((maxTokens - 40) / 2 / 2));
  return `${text.slice(0, chars)}\n……（中间省略，原文在聊天记录里，可用 search_conversation 找回）……\n${text.slice(-chars)}`;
}

/** 本机时区的「年-月-日 时:分」。 */
export function localMinute(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 一段记录在上下文里的样子。Bot 的段不带时刻（它跟在输入后面），工具结果一律不带。 */
export function renderEntry(entry: ConversationEntry): string {
  const head = entry.speaker === "bot" ? `【${entry.label}】` : `【${entry.label} · ${localMinute(entry.at)}】`;
  const tools = entry.tools.length ? `（这一轮用过的工具：${entry.tools.join("；")}。结果没有保留，需要时重新查看）` : "";
  return [head, entry.text, tools].filter(Boolean).join("\n");
}
