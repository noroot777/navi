// 用户选了「到此为止」、一个字都没补：没有活要交给执行者，只把决定记下，不叫醒它。提问收掉，自动预约上的复审同一笔
// 作罢（他自己手存的不动），任务停在原来的状态。执行者下一次因为别的话起跑时，开头会告诉它这件事是这么定的
// （prompts.ts `userDecisionNote`）。那句答复照样写进执行者那条会话的正文（`writeStopReply`）：手机、复制整段会话、
// 审查者和别的智能体读的都是正文。
//
// 补了话的、直接打字说的照旧送给执行者：那可能是新要求。任务没停在终态（队列里停着等答复的）也照旧送：那一问撤掉
// 之后它得有一轮来收尾，不然队列会把它当成该接着跑的。
//
// 记的时候占着回合锁：执行者起跑是先占锁、再读有哪些决定要带上，所以要么它起跑时已经读得到这一条，要么它已经占着锁
// 在干活、这句话照旧排给它。不会记下了却没有哪一轮带上。锁被别的事占着（另一个窗口正在记同一道题、改状态、接力）不等于
// 有人在干活：等它办完再记，等太久就请用户再点一次，不拿去叫醒执行者。
import { and, eq } from "drizzle-orm";
import { ANSWER_PREFIX, type AgentType, type SessionRole } from "@navi/shared";
import { stopsAlone } from "@navi/shared/review-advice";
import { bus } from "../bus.js";
import { writeUserConversationTurn } from "../conversation-turn.js";
import { db } from "../db/index.js";
import { reviewAdvices, sessions, tasks } from "../db/schema.js";
import { dropFollowUpReservation } from "../free-review-reservations.js";
import { handoffBlockReason } from "../handoff-guard.js";
import type { ConclusionTransaction } from "../regression-conclusion-commit.js";
import { claimOwnTurnWhenReady, releaseTurn, turnRole, type TurnIdentity } from "../runs.js";
import { appendTranscriptLine } from "../task-timeline.js";
import { questionWaitMatches } from "../task-wait-ownership.js";
import { isDiagnosticSession } from "../turn-failure.js";
import { decideAdviceBy, type Picked } from "./asked.js";
import type { AdviceRow } from "./store.js";

type TaskRow = typeof tasks.$inferSelect;

/** 那道题在读完之后、落库之前被别处定掉了：整笔不算。 */
export class AdviceMoved extends Error {}

/** 回合锁一直被不是执行者的事占着，或者答复写不进会话正文：什么都没记，请他再点一次。 */
export class AdviceBusy extends Error {}

const PLACEHOLDER_WAIT_MS = 5_000;

/** 占住回合锁；null = 执行者正在干活（或正要起跑）。 */
async function claimIdle(taskId: string): Promise<TurnIdentity | null> {
  const until = Date.now() + PLACEHOLDER_WAIT_MS;
  for (;;) {
    const turn = await claimOwnTurnWhenReady(taskId, "status");
    if (turn) return turn;
    const role = turnRole(taskId);
    if (role === "single" || role === "side") return null;
    if (Date.now() >= until) throw new AdviceBusy("这条任务正在忙别的（比如审查、接力、验收），还没记下，过一会儿再选");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const settled = (task: TaskRow): boolean => task.mode === "single" && ["done", "failed", "canceled"].includes(task.status);

/** 从答题卡答的没有点名是哪一次，按提问的占位找。 */
async function askedOn(task: TaskRow): Promise<AdviceRow | null> {
  if (!questionWaitMatches(task)) return null;
  return (await db.select().from(reviewAdvices).where(eq(reviewAdvices.askedOccupancy, task.waitOwnership!.question!.occupancy))).at(0) ?? null;
}

function stopsHere(row: AdviceRow | null, picked: Picked): boolean {
  return row?.status === "awaiting_user" && stopsAlone(row.question, picked.chosen, picked.text);
}

/**
 * 只要记下的就在这里记完，交回 `record` 的结果；该照旧送给执行者的交回 null。`row` = 用户点名的那一次。`record` 自己
 * 开事务，在里面调 `recordStop`；交给它的是占住锁之后重读的任务。
 */
export async function haltQuietly<T>(task: TaskRow, picked: Picked, row: AdviceRow | null, record: (task: TaskRow) => Promise<T>): Promise<T | null> {
  if (!settled(task) || !stopsHere(row ?? await askedOn(task), picked)) return null;
  const turn = await claimIdle(task.id);
  if (!turn) return null;
  let result: T;
  try {
    const current = (await db.select().from(tasks).where(eq(tasks.id, task.id))).at(0);
    if (!current || current.archived || handoffBlockReason(current.handoff)) throw new AdviceMoved("任务刚刚归档或接力走了，刷新后再看");
    if (!settled(current)) return null;
    result = await record(current);
  } finally {
    releaseTurn(task.id, turn);
  }
  // 建在它上面的任务可能在等这一问；排着的话由放锁那一刻接着送。
  bus.publish({ type: "task.review", taskId: task.id });
  (await import("../prerequisite-launch.js")).notePrerequisiteProgress(task.id);
  return result;
}

export async function recordStop(transaction: ConclusionTransaction, taskId: string,
  target: { adviceId: string } | { occupancy: string }, picked: Picked): Promise<void> {
  if (!await decideAdviceBy(transaction, taskId, target, { ...picked, id: null })) throw new AdviceMoved("这道题已经不在等你选了，刷新后再看");
  await dropFollowUpReservation(taskId, transaction);
}

/**
 * 把那句答复写进执行者最近那条会话的正文。此刻没有回合在跑，所以这一句不属于任何回合（`turnStartedAt: null`）：
 * 没有谁收下过它，「重试上一回合」也不拿它当要重投的话（task-retry-turn.ts）。`answerId` = 问答历史里的那条记录，页面
 * 凭它认成同一句。
 *
 * 排在落库那一笔的最后一步、提交之前：写不进去就整笔不算，题还摆着，他再点一次；不会有「定了、正文里却没有」。提交之后
 * 才调交回的那一下，让开着的页面看见。写完正好没提交成的，正文里多一句他确实说过的话，再答一次照旧。
 */
export async function writeStopReply(transaction: ConclusionTransaction, taskId: string,
  reply: { text: string; at: string; answerId?: string }): Promise<() => void> {
  // 会话行跨回合复用，「最近」按最近一次回合排（同 task-retry-turn.ts 的 latestSessionOf）。
  const turnAt = (row: typeof sessions.$inferSelect) => row.turnStartedAt ?? row.startedAt;
  const session = (await transaction.select().from(sessions).where(and(eq(sessions.taskId, taskId), eq(sessions.role, "single"))))
    .filter((row) => !isDiagnosticSession(row)).sort((a, b) => turnAt(a).localeCompare(turnAt(b))).at(-1);
  // 一轮都没跑过的任务没有正文可写。
  if (!session) return () => {};
  let announce = () => {};
  try {
    await appendTranscriptLine(taskId, session, (out) => {
      const written = writeUserConversationTurn({
        taskId, sessionId: session.id, role: session.role as SessionRole, agentType: session.agentType as AgentType, out,
        text: `${ANSWER_PREFIX}\n${reply.text}`, at: reply.at, answerIds: reply.answerId ? [reply.answerId] : [],
      });
      announce = written.announce;
      return written.identity;
    });
  } catch (error) {
    console.warn(`[navi] 到此为止那句答复写不进会话正文，这一次不算 ${taskId}:`, error);
    throw new AdviceBusy("这句答复没能写进会话记录，还没记下，过一会儿再选");
  }
  return announce;
}
