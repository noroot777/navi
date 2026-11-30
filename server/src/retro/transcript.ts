// 一个回合说了什么：从会话 .md 里按回合切出用户的话、智能体的回复正文，审查只取那一轮的结论。
//
// .md 本来就只有对话正文（工具调用和工具输出在 trace 里，不在这），所以「剥掉工具」在这里就是
// 不去碰 trace。系统注记（结算说明、时间线旁注）不是谁说的话，一律不送。
//
// 切回合：新记录每一段都带 `turnStartedAt`，直接认；老记录没有，就按时间粗切 —— 带时刻的段落
// 用自己的时刻，没时刻的正文跟着它前面那一段走，落在 [回合起点, 收尾] 之间的算这一回合。
import { readFile } from "node:fs/promises";
import { eq } from "drizzle-orm";
import { parseSessionOutput, type ConvSeg } from "@navi/shared/session-output";
import { db } from "../db/index.js";
import { freeReviewRounds } from "../db/schema.js";
import { readableRunPath, sessionTranscriptPath } from "../transcript.js";
import type { RetroUnit } from "./units.js";

export type UnitContent = {
  unit: RetroUnit;
  /** 用户说的话（真人）。 */
  you: string[];
  /** 系统转进来的话（审查打回的修复指令、哨兵唤醒…），只当背景。 */
  relayed: string[];
  agent: string;
  /** 审查结论（只有 review 那一种有）。 */
  review: string;
};

// 粗切时的余量：用户那句话常常比回合起点早几毫秒落盘。
const SLACK_MS = 5_000;

function segAt(seg: ConvSeg): string | undefined {
  return seg.kind === "agent" ? seg.at ?? seg.endedAt : seg.at;
}

/** 这条会话里属于 [startedAt, endedAt] 那一回合的段落。 */
export function sliceTurn(segs: readonly ConvSeg[], startedAt: string, endedAt: string): ConvSeg[] {
  const from = Date.parse(startedAt) - SLACK_MS;
  const to = Date.parse(endedAt) + 1_000;
  const picked: ConvSeg[] = [];
  let cursor = Number.NaN;
  for (const seg of segs) {
    if (typeof seg.turnStartedAt === "string") {
      if (seg.turnStartedAt === startedAt) picked.push(seg);
      const at = segAt(seg);
      if (at) cursor = Date.parse(at);
      continue;
    }
    // 带号却没有回合（null）的是回合之外写下的，不属于任何回合。
    if (typeof seg.seq === "number") continue;
    const at = segAt(seg);
    if (at) cursor = Date.parse(at);
    if (!Number.isNaN(cursor) && cursor >= from && cursor <= to) picked.push(seg);
  }
  return picked;
}

/** 正文太长时留头留尾：开头说要做什么，结尾是做成了什么，中间多半是过程。 */
export function clip(text: string, head: number, tail: number): string {
  const t = text.trim();
  if (t.length <= head + tail + 20) return t;
  return `${t.slice(0, head)}\n……（中间省略 ${t.length - head - tail} 字）……\n${t.slice(-tail)}`;
}

/**
 * 正文这次没读出来（文件不在、没权限、读盘出错）。跟「读出来是空的」是两回事：空的是真没说话，
 * 记 skipped；读不出来的不知道说了什么，调用方记 unreadable、过一阵再读（units.ts），不许当成空。
 */
export class TranscriptReadError extends Error {}

const transcriptCache = new Map<string, ConvSeg[]>();

async function sessionSegs(taskId: string, sessionId: string): Promise<ConvSeg[]> {
  const path = readableRunPath(sessionTranscriptPath(taskId, sessionId));
  const hit = transcriptCache.get(path);
  if (hit) return hit;
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    throw new TranscriptReadError(`会话正文读不出来：${(error as NodeJS.ErrnoException).code ?? String(error)}`);
  }
  const segs = parseSessionOutput(raw);
  // 只缓存一批里会反复读的那几份；批与批之间清掉（会话还在往下写）。
  transcriptCache.set(path, segs);
  return segs;
}

export function forgetTranscripts(): void {
  transcriptCache.clear();
}

export async function readUnit(unit: RetroUnit): Promise<UnitContent> {
  if (unit.kind === "review") {
    const row = (await db.select({ conclusion: freeReviewRounds.conclusion }).from(freeReviewRounds)
      .where(eq(freeReviewRounds.id, unit.sessionId))).at(0);
    return { unit, you: [], relayed: [], agent: "", review: clip(row?.conclusion ?? "", 2500, 1500) };
  }
  const segs = sliceTurn(await sessionSegs(unit.taskId, unit.sessionId), unit.startedAt, unit.at);
  const you: string[] = [];
  const relayed: string[] = [];
  const agent: string[] = [];
  for (const seg of segs) {
    if (seg.kind === "user") {
      const text = seg.text.trim();
      if (!text) continue;
      if (seg.bySystem) relayed.push(clip(text, seg.monitorWake ? 300 : 1500, 300));
      else you.push(clip(text, 2500, 800));
    } else if (seg.kind === "agent" && seg.text.trim()) {
      agent.push(seg.text.trim());
    }
  }
  return { unit, you, relayed, agent: clip(agent.join("\n\n"), 1500, 4000), review: "" };
}

// 用户那边的例行一句：只是让它接着干、或者表示收到。
const ROUTINE = /^(继续(吧|干|做)?|接着(做|干)?|好的?|好滴|嗯+|行|可以|收到|谢谢|辛苦了?|是的?|对|ok(ay)?|go on|continue|yes|y|thanks?)[\s。.!！~～]*$/i;
// 智能体那边的例行一句：只是应声、说要接着做，没有任何结果。比的是去掉标点空白之后的整句。
const ACK = /^(好的?|好滴|收到|明白了?|了解|嗯+|行|没问题|ok(ay)?|sure)?(我)?(这就|马上|现在)?(已经?|会)?(继续|接着(做|干)?)?(了|中)?$/i;
const bare = (text: string) => text.replace(/[\s，,。.!！~～、;；:：]+/g, "");

/**
 * 这一回合是不是例行的：用户只说了「继续」「好的」这类话（或者没说话），智能体也只是应了一声、
 * 没交代任何结果，中间也没有系统转进来的消息。这种直接记 skipped，不送模型。
 *
 * 判据是「两边都是明确的套话」，不看字数：「继续」换来一句「查明是磁盘满了，已清理并恢复备份」
 * 很短，却是实打实的进展。拿不准的一律送模型，它自己也可以回 skip。
 */
export function isRoutine(content: UnitContent): boolean {
  if (content.unit.kind === "review") return !content.review.trim();
  if (content.relayed.length) return false;
  if (!content.you.every((text) => ROUTINE.test(text.trim()))) return false;
  const agent = bare(content.agent);
  return agent.length <= 24 && ACK.test(agent);
}

export const isEmpty = (content: UnitContent): boolean =>
  !content.you.length && !content.relayed.length && !content.agent.trim() && !content.review.trim();
