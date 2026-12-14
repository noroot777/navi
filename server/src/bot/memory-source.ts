// 「记住」是哪句对话引起的（docs/bots.md §3「可点回是哪句对话让它记下的」）。
//
// Bot 调工具时带的是回合凭证：凭证认的是对话任务，回合本身 = 这条任务此刻在跑的那条会话 + 它的回合起点
// （sessions.turn_started_at，跟转录里每条记录的 `turnStartedAt` 同一个值）。引起这一轮的那句话就是
// 这个回合里的第一条真人 / 系统记录：从转录尾部往前读，认 `turnStartedAt` 对得上的那条，取它的号和原话。
// 号给页面滚到那句话；原话摘一段存下来，会话删了、转录挪了也还看得出当时说的是什么。
//
// 从尾部往前读，读不到就加倍再读（一轮里工具输出很长时，开头那句话可能在几兆之前），直到读完整份。
// 拿不到（老会话没有记录身份）就只留会话和回合：回合本身已经能对上回复下面那行淡字。
import { open } from "node:fs/promises";
import { and, desc, eq, isNull } from "drizzle-orm";
import { parseSessionOutput } from "@navi/shared/session-output";
import type { BotMemorySource } from "@navi/shared/bot-memory";
import { db } from "../db/index.js";
import { sessions } from "../db/schema.js";
import { readableRunPath, sessionTranscriptPath } from "../transcript.js";

const TAIL_STEPS = [512 * 1024, 4 * 1024 * 1024, 32 * 1024 * 1024, Infinity];
const QUOTE_MAX = 120;

/** 对话任务此刻这一轮的来源；不在回合里（没有在跑的会话）返回 null。 */
export async function currentTurnSource(taskId: string): Promise<BotMemorySource | null> {
  const [session] = await db.select({ id: sessions.id, turnStartedAt: sessions.turnStartedAt }).from(sessions)
    .where(and(eq(sessions.taskId, taskId), isNull(sessions.endedAt)))
    .orderBy(desc(sessions.turnStartedAt), desc(sessions.startedAt)).limit(1);
  if (!session?.turnStartedAt) return null;
  const opening = await turnOpening(sessionTranscriptPath(taskId, session.id), session.turnStartedAt).catch(() => null);
  return { sessionId: session.id, turnStartedAt: session.turnStartedAt, seq: opening?.seq ?? null, quote: opening?.quote ?? null };
}

async function turnOpening(path: string, turnStartedAt: string): Promise<{ seq: number | null; quote: string } | null> {
  const handle = await open(readableRunPath(path), "r");
  try {
    const { size } = await handle.stat();
    for (const step of TAIL_STEPS) {
      const length = Math.min(size, step);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, size - length);
      let text = buffer.toString("utf8");
      // 从中间截开的第一行不完整，丢掉。
      if (length < size) text = text.slice(text.indexOf("\n") + 1);
      const opening = parseSessionOutput(text)
        .find((seg) => seg.kind !== "agent" && seg.turnStartedAt === turnStartedAt);
      if (opening) {
        const said = opening.text.replace(/\s+/g, " ").trim();
        return { seq: opening.seq ?? null, quote: said.length > QUOTE_MAX ? `${said.slice(0, QUOTE_MAX)}…` : said };
      }
      if (length >= size) return null;
    }
    return null;
  } finally {
    await handle.close();
  }
}
