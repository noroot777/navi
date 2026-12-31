import type { DiscussionParticipant } from "@navi/shared";
import { discussionName, discussionSide, DISCUSSION_SIZE } from "@navi/shared/discussion";
import { and, desc, eq, gte } from "drizzle-orm";
import { db } from "./db/index.js";
import { freeReviewDebates as talks, freeReviewDebateTurns as turns, sessions } from "./db/schema.js";

export function participantsOf(talk: { participants: string | null }): DiscussionParticipant[] {
  try {
    const parsed = JSON.parse(talk.participants ?? "[]") as DiscussionParticipant[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

const RESULT_BUDGET = 60_000;

// 只交接已结束的双人讨论。双方每段都提交完整意见，最后一次发言即各自的最终版本。
// 直接读原记录，删掉讨论后不留下独立副本。新会话或上一回合没正常结束时重新带上结果。
export async function discussionResultsFor(taskId: string, previous?: typeof sessions.$inferSelect): Promise<string> {
  const since = previous?.exitStatus === 0 && !previous.stoppedAs && !previous.sideTurn ? previous.turnStartedAt : null;
  const rows = await db.select({
    id: talks.id, participants: talks.participants, topic: talks.topic, outcome: talks.outcome,
  }).from(talks).where(and(
    eq(talks.taskId, taskId), eq(talks.kind, "discussion"), eq(talks.status, "finished"),
    since ? gte(talks.finishedAt, since) : undefined,
  )).orderBy(desc(talks.finishedAt));
  const blocks: string[] = [];
  let size = 0;
  for (const row of rows) {
    const people = participantsOf(row);
    if (!row.outcome || people.length !== DISCUSSION_SIZE || !people.every((p) => p.guestId && !p.host)) continue;
    const last = await db.select({ side: turns.side, statement: turns.statement, summary: turns.summary })
      .from(turns).where(and(eq(turns.debateId, row.id), eq(turns.status, "done")))
      .orderBy(desc(turns.seq)).limit(DISCUSSION_SIZE);
    const opinions = people.map((person) => {
      const turn = last.find((item) => item.side === discussionSide(person));
      return { name: discussionName(person), turn };
    });
    if (opinions.some(({ turn }) => !turn?.statement)) continue;
    const outcome = row.outcome === "agreed" ? "双方已达成共识" : "达到轮数上限，未确认共识";
    const format = (brief: boolean) => `议题：${row.topic}\n${outcome}\n` +
      opinions.map(({ name, turn }) => `【${name}】\n${brief && turn?.summary ? turn.summary : turn?.statement}`).join("\n\n");
    // 优先完整保留最近一场，较早的讨论放不下时退为双方摘要。
    let block = format(false);
    if (size && size + block.length > RESULT_BUDGET) {
      block = format(true);
      if (size + block.length > RESULT_BUDGET) break;
    }
    blocks.unshift(block);
    size += block.length;
    if (size >= RESULT_BUDGET) break;
  }
  if (!blocks.length) return "";
  return "【讨论结果】以下是两位讨论者的建议，仅作执行参考。保留未解决的分歧，按用户本轮指令决定是否执行。\n" +
    blocks.join("\n\n") + "\n【讨论结果结束】\n\n";
}
