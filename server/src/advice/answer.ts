// 顾问给出判断之后，两个人对它说的话：
//   · 用户 —— 从选择题里选一个（或者自己写一句）、推翻顾问替他定的；
//   · 执行者 —— 动手之前表态：采纳 / 部分采纳 / 拒绝。拒绝不停下来，也不回头去问顾问，写清依据和打算就接着修。
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { Context } from "hono";
import type { FreeReviewDisputeResolution } from "@navi/shared";
import { REVIEW_ADVICE_STANCE_LABELS, adviceChoiceText } from "@navi/shared/review-advice";
import { actorOf, ownerIdOf } from "../auth/context.js";
import { bus } from "../bus.js";
import { db } from "../db/index.js";
import { freeReviewRounds, reviewAdvices, scheduledMessages, tasks } from "../db/schema.js";
import { dropFollowUpReservation } from "../free-review-reservations.js";
import { withRulingGate } from "../free-review-ruling-gate.js";
import { turnIdentity, turnRole } from "../runs.js";
import { answerTask } from "../task-answer.js";
import { questionOccurrenceOf } from "../task-wait-ownership.js";
import { now } from "../util.js";
import { decideAdviceBy, linkAdviceReply, type Picked } from "./asked.js";
import { AdviceBusy, AdviceMoved, haltQuietly, recordStop, writeStopReply } from "./halt.js";
import { stanceOf } from "./input.js";
import { adviceMark, overturnPrompt, userDecisionNote } from "./prompts.js";
import { askAboutDispute } from "./run.js";
import { ADVICE_BUSY, ADVISOR_ONLY_SUBMITS, adviceById, adviceHolds, adviceOverturnable, adviceTurnActive, advicesOf, noteAdvice, patchAdvice, type AdviceRow } from "./store.js";

type TaskRow = typeof tasks.$inferSelect;

async function adviceOn(taskId: string, adviceId: string): Promise<AdviceRow> {
  const row = await adviceById(adviceId);
  if (!row || row.taskId !== taskId) throw new Error("没有这次顾问记录");
  return row;
}

/**
 * 用户对着某一次顾问的题定了：选第几个（`choice`，可以补一句 `note`），或者都不选、自己写（只有 `note`）。认的是他
 * 点名的这一次，两种走同一条路。看驳回的等于下一档裁定（自己写归裁定那一路，这里只收选项），其余的等于答了任务上
 * 那道提问。
 */
export async function chooseAdvice(c: Context, taskId: string, adviceId: string, input: { choice?: unknown; note?: unknown }): Promise<Response> {
  const row = await adviceOn(taskId, adviceId);
  if (row.status !== "awaiting_user" || !row.question) return c.json({ error: "这道题已经不在等你选了，刷新后再看", stale: true }, 409);
  const own = input.choice == null && row.trigger !== "dispute";
  const index = Number(input.choice);
  const choice = Number.isInteger(index) ? row.question.choices[index - 1] : undefined;
  if (!choice && !own) return c.json({ error: `choice 要是 1–${row.question.choices.length} 里的一个` }, 400);
  const note = typeof input.note === "string" ? input.note.trim() : "";
  if (own && !note) return c.json({ error: "写一句你想要的做法，或者选一个" }, 400);
  const text = choice ? adviceChoiceText(choice) + (note ? `\n${note}` : "") : note;
  if (row.trigger !== "dispute") return answerAdvice(c, row, { text, chosen: choice ? index : null });
  const { resolveFreeReviewDispute } = await import("../free-review-dispute.js");
  const result = await resolveFreeReviewDispute(taskId, choice!.resolution!, text, { runId: row.runId!, round: row.round! }, null, index);
  // 转独立任务的那一档按档记（free-review-defer.ts），几个选项同一档时认不出是哪一个：这里照他真点的那一个记。
  await patchAdvice(row, { chosen: index, userReply: note || null });
  return c.json(result);
}

/**
 * 把选的那一项、或他自己写的那一句送给执行者，跟「他定了」同一笔落库（asked.ts）。提问还在任务上就是答那道提问，带的是**这条记录当初摆成
 * 的那一次**的身份：题在这之间换过，哪怕题面一样也答不到新题上。提问已经不在任务上（被别的操作撤掉）时，当作用户说
 * 的一句话送过去，照样只定得下他点名的这一条。
 */
async function answerAdvice(c: Context, row: AdviceRow, picked: Picked): Promise<Response> {
  const stale = () => c.json({ error: "这道题已经不在等你选了，刷新后再看", stale: true }, 409);
  const task = (await db.select().from(tasks).where(eq(tasks.id, row.taskId))).at(0);
  if (!task) return c.json({ error: "not found" }, 404);
  if (row.resumeEpoch !== null) return c.json({ error: "这道题还没摆出来，稍等几秒再选" }, 409);
  if (task.question) {
    const occurrence = `q:${row.askedOccupancy}`;
    if (questionOccurrenceOf(task) !== occurrence) return stale();
    return answerTask(c, row.taskId, { answer: picked.text, questionOccurrence: occurrence }, picked.chosen);
  }
  if (task.archived) return c.json({ error: "任务已归档，先取消归档再选", archived: true }, 409);
  try {
    const halted = await haltQuietly(task, picked, row, async (current) => {
      if (current.question) throw new AdviceMoved("任务又提了一个新问题，刷新后再看");
      const at = now();
      const announce = await db.transaction(async (transaction) => {
        await recordStop(transaction, row.taskId, { adviceId: row.id }, picked);
        return writeStopReply(transaction, row.taskId, { text: picked.text, at });
      }, { behavior: "immediate" });
      announce();
      return true;
    });
    if (halted) return c.json({ answered: true, resumed: false });
  } catch (error) {
    if (error instanceof AdviceMoved) return stale();
    if (error instanceof AdviceBusy) return c.json({ error: error.message }, 409);
    throw error;
  }
  const { flushPendingWhenTurnIdle, pendingMessageRow, publishPendingMessages } = await import("../pending-messages.js");
  const sent = await db.transaction(async (transaction) => {
    const current = (await transaction.select({ question: tasks.question }).from(tasks).where(eq(tasks.id, row.taskId))).at(0);
    const message = pendingMessageRow({ taskId: row.taskId, text: picked.text, ownerUserId: ownerIdOf(actorOf(c)) });
    if (!current || current.question || !await decideAdviceBy(transaction, row.taskId, { adviceId: row.id }, { ...picked, id: message.id })) return false;
    await transaction.insert(scheduledMessages).values(message);
    return true;
  }, { behavior: "immediate" });
  if (!sent) return stale();
  bus.publish({ type: "task.review", taskId: row.taskId });
  publishPendingMessages(row.taskId);
  flushPendingWhenTurnIdle(row.taskId);
  return c.json({ answered: true, resumed: false, queued: true });
}

/** 用户推翻顾问定的那个结论。看驳回的改判成他说的那一档；其余的把他的话交给执行者去做。 */
export async function overturnAdvice(
  c: Context, taskId: string, adviceId: string,
  input: { note: string | null; resolution: FreeReviewDisputeResolution | null },
): Promise<void> {
  const row = await adviceOn(taskId, adviceId);
  if (row.status !== "decided" || row.decidedBy !== "advisor") throw new Error("这个结论不是顾问定的，没有可推翻的");
  if (row.overturnedAt) throw new Error("已经推翻过了");
  if (await adviceHolds(taskId)) throw new Error(ADVICE_BUSY);
  if (!adviceOverturnable(row, await advicesOf(taskId))) throw new Error("后面已经另有决定（或正等你定），这一个不作数了");
  const task = (await db.select().from(tasks).where(eq(tasks.id, taskId))).at(0);
  if (!task || task.archived) throw new Error("任务不存在或已归档");
  if (row.trigger === "dispute") {
    if (!input.resolution) throw new Error("推翻顾问的裁定要说清改成哪一档：让它接着改，还是这一轮不用改了");
    if (task.status === "running" || task.status === "queued") throw new Error("任务正在跑，等这一轮结束再改判");
    await reruleDispute(row, input.resolution, input.note);
  } else if (!input.note) throw new Error("写一句你希望怎么做：推翻之后执行者照你这句话改");
  const { flushPendingWhenTurnIdle, pendingMessageRow, publishPendingMessages } = await import("../pending-messages.js");
  // 推翻和发给执行者的那句话同一笔：连点两下只有一次算数，话也只有一句。
  const message = row.trigger === "dispute" ? null
    : pendingMessageRow({ taskId, text: overturnPrompt(row, input.note!), ownerUserId: ownerIdOf(actorOf(c)) });
  await db.transaction(async (transaction) => {
    const overturned = await transaction.update(reviewAdvices)
      .set({ overturnedAt: now(), overturnNote: input.note, decisionMessageId: message?.id ?? null })
      .where(and(eq(reviewAdvices.id, row.id), isNull(reviewAdvices.overturnedAt))).returning({ id: reviewAdvices.id });
    if (!overturned.length) throw new Error("已经推翻过了");
    if (message) await transaction.insert(scheduledMessages).values(message);
  }, { behavior: "immediate" });
  bus.publish({ type: "task.review", taskId });
  await noteAdvice(row, "receipt", `你推翻了顾问的判断${input.note ? `：${input.note}` : "。"}`);
  if (message) {
    publishPendingMessages(taskId);
    flushPendingWhenTurnIdle(taskId);
  }
}

/**
 * 把顾问下的那一档裁定撤掉，按用户的重新裁。整段占着裁定闸：撤掉到重裁之间这条驳回又是「没裁定」，不许按预约
 * 开审的那一路插进来。重裁没成（锚点对不上不算，那是裁完之后的事）就还原，不留一条谁都没裁过的驳回。
 */
async function reruleDispute(row: AdviceRow, resolution: FreeReviewDisputeResolution, note: string | null): Promise<void> {
  const { resolveFreeReviewDispute } = await import("../free-review-dispute.js");
  await withRulingGate(row.taskId, async () => {
    const where = and(eq(freeReviewRounds.runId, row.runId!), eq(freeReviewRounds.round, row.round!));
    const before = (await db.select().from(freeReviewRounds).where(where)).at(0);
    if (!before?.disputeResolution || before.disputeRuledBy !== "advisor") throw new Error("这条驳回现在的裁定不是顾问下的");
    if (before.disputeResolution === resolution) throw new Error("和顾问定的一样，不用改");
    await db.update(freeReviewRounds).set({
      disputeResolution: null, disputeResolvedAt: null, disputeResolutionNote: null, disputeRuledBy: null,
    }).where(where);
    try {
      await resolveFreeReviewDispute(row.taskId, resolution, note, { runId: row.runId!, round: row.round! });
    } catch (error) {
      await db.update(freeReviewRounds).set({
        disputeResolution: before.disputeResolution, disputeResolvedAt: before.disputeResolvedAt,
        disputeResolutionNote: before.disputeResolutionNote, disputeRuledBy: before.disputeRuledBy,
      }).where(and(where, isNull(freeReviewRounds.disputeResolution)));
      throw error;
    }
  });
}

/** 交到执行者手上、顾问定的、还没表过态的那一次（最近一条）。看驳回的也算：审查意见裁过了，顾问给的做法照样可以不认。 */
const awaitingStance = async (taskId: string): Promise<AdviceRow | null> =>
  (await advicesOf(taskId)).filter((row) => row.status === "decided" && row.decidedBy === "advisor"
    && row.handedAt && !row.stance && !row.overturnedAt).at(-1) ?? null;

/** 执行者表态（MCP `respond_advice`）。只认执行者自己的回合；对哪一次判断表态由它点名，编号写在交给它的正文里。 */
export async function respondAdvice(taskId: string, raw: Record<string, unknown>, caller: { turnToken: string | null }): Promise<{ adviceId: string; stance: string }> {
  const stance = stanceOf(raw);
  const turn = turnIdentity(taskId);
  if (turn?.role !== "single" || (turn.token && turn.token !== caller.turnToken)) throw new Error("只有正在干活的执行者能对顾问的判断表态");
  const row = await adviceOn(taskId, stance.adviceId);
  if (row.status !== "decided" || row.decidedBy !== "advisor" || row.overturnedAt) throw new Error("这次判断不等你表态；接着干活就行");
  const written = await db.update(reviewAdvices).set({
    stance: stance.kind, stanceSummary: stance.summary, stanceReason: stance.reason, stancePlan: stance.plan, stanceAt: now(),
  }).where(and(eq(reviewAdvices.id, row.id), isNull(reviewAdvices.stance))).returning({ id: reviewAdvices.id });
  if (!written.length) throw new Error("已经表过态了，接着干活就行");
  await noteAdvice(row, stance.kind === "adopt" ? "receipt" : "alert", `执行者对顾问的判断：${REVIEW_ADVICE_STANCE_LABELS[stance.kind]}。${stance.summary}`);
  bus.publish({ type: "task.review", taskId });
  return { adviceId: row.id, stance: stance.kind };
}

/**
 * `complete_task` 该不该先挡一下：顾问那一轮不确认完成；执行者还没对顾问的判断表态，提醒一次，第二次放行 ——
 * 缺的是一条记录，不拿它卡住任务。
 */
export async function completionAdviceBlock(taskId: string): Promise<string | null> {
  if (await adviceTurnActive(taskId)) return ADVISOR_ONLY_SUBMITS;
  if (turnRole(taskId) !== "single") return null;
  const row = await awaitingStance(taskId);
  if (!row || row.stanceRemindedAt) return null;
  await patchAdvice(row, { stanceRemindedAt: now() });
  return `你还没有对顾问的判断表态：调 respond_advice(taskId="${taskId}", adviceId="${row.id}", stance="adopt|partial|reject", …) 说清采纳、部分采纳还是拒绝，再确认完成。`;
}

/**
 * 执行者要开始一轮了：这一轮要不要附上「用户被问到什么、定了什么」（顾问的话执行者的会话里没有），这句话是不是冲着
 * 摆着的那道题来的。`messageId` = 真人发的哪一条；后端代写的、重跑旧回合的没有，它们不是在答题。
 *
 *  · `note` —— 拼到提示末尾：用户定过、还没随一个正常结束的回合交到的，逐条附上；直接打的这一句算定了的，也附。
 *  · `keepsQuestion` —— 题还摆着、这一轮又不是在答它（写在摆题之前就排着的话），那张卡不许被顶掉。
 *  · `told` —— 输入确认收下那一刻才做：逐条记「交到手上了」，选了到此为止的撤掉自动复审。没收下就什么都没发生。
 */
export async function adviceForTurn(task: TaskRow, text: string, messageId: string | undefined): Promise<{
  note: string; keepsQuestion: boolean; told?: () => Promise<void>;
}> {
  const reply = messageId ? await linkAdviceReply(task.id, messageId) : null;
  const rows = await advicesOf(task.id);
  const written = rows.filter((row) => text.includes(adviceMark(row)));
  const noted = rows.filter((row) => row.briefPending && !written.includes(row));
  if (reply) noted.push(reply);
  const note = noted.map((row) => userDecisionNote(row, rows.find((item) => item.id === row.previousId) ?? null, row.decisionMessageId === messageId)).join("");
  const keepsQuestion = !!task.question && !reply && rows.some((row) => row.status === "awaiting_user" && row.askedOccupancy
    && questionOccurrenceOf(task) === `q:${row.askedOccupancy}`);
  if (!written.length && !noted.length) return { note, keepsQuestion };
  return { note, keepsQuestion, told: () => adviceTold(task.id, [...written, ...noted].map((row) => row.id),
    noted.filter((row) => !row.quiet && row.chosen !== null && row.question!.choices[row.chosen - 1]?.stop).map((row) => row.id)) };
}

/**
 * 这几条随收下的这一轮交到了。`stops` = 其中用户选了到此为止的：自动预约上的复审同一笔作罢（他自己手存的不动，同驳回
 * 那一路）。没叫醒执行者的那种不算在内：记下时就作罢过了，现在挂着的是后来的。
 */
async function adviceTold(taskId: string, ids: string[], stops: string[]): Promise<void> {
  await db.transaction(async (transaction) => {
    const first = await transaction.update(reviewAdvices).set({ handedAt: now() })
      .where(and(inArray(reviewAdvices.id, ids), isNull(reviewAdvices.handedAt))).returning({ id: reviewAdvices.id });
    if (first.some((row) => stops.includes(row.id))) await dropFollowUpReservation(taskId, transaction);
  }, { behavior: "immediate" });
  bus.publish({ type: "task.review", taskId });
}

/** 执行者一轮收完：这一轮带上的来龙去脉算交到了（跑着的时候用户才定的，留给下一轮）；这一轮里驳回过审查、又设了顾问的，现在去问。 */
export async function adviceAfterExecutorTurn(taskId: string, role: string, turnOk: boolean): Promise<void> {
  if (role !== "single" || turnRole(taskId) === "side") return;
  if (turnOk) {
    await db.update(reviewAdvices).set({ briefPending: false })
      .where(and(eq(reviewAdvices.taskId, taskId), eq(reviewAdvices.briefPending, true), isNotNull(reviewAdvices.handedAt)));
  }
  await askAboutDispute(taskId, turnOk);
}
