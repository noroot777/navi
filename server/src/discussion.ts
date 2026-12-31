// 发起时选定两位讨论者，各用本场专属会话。每段通过 debate_reply 交卷，结算里换人。
// 两方同意或轮数用完就结束，执行器在下一次工作时接收最终意见（discussion-result.ts）。
// 旧版已经在写合稿的回合仍能正常收尾。讨论期间用户消息排队，结束后放行。
import type { AgentType, DiscussionParticipant, DiscussionRounds, TaskDiscussion } from "@navi/shared";
import { AGENT_TYPES } from "@navi/shared";
import {
  discussionAgreed, discussionRoundsLabel, discussionRoundsOf, discussionTotalSegments, isBlindSeq,
  discussionName, discussionSide, discussionSpeakerName, discussionTargets, duplicateDiscussionTarget,
  DISCUSSION_SIZE, speakerAt,
} from "@navi/shared/discussion";
import { asc, and, eq } from "drizzle-orm";
import { executorScopeForOwner } from "./auth/owned-executors.js";
import { bus } from "./bus.js";
import { ADVICE_BUSY, adviceHolds } from "./advice/store.js";
import { CONFLICT_QUEUED, conflictHandoffQueued } from "./conflict-ledger.js";
import { db } from "./db/index.js";
import { freeReviewDebates, freeReviewRuns, tasks } from "./db/schema.js";
import { backgroundOf, snapshotDiscussionBackground, writeSpokenRecord } from "./discussion-background.js";
import { discussionSegmentPrompt, type SpokenSegment } from "./discussion-prompts.js";
import { participantsOf } from "./discussion-result.js";
import { plainSummaryOf } from "./free-review-dispute.js";
import { releaseFreeWorkflowAction, tryAcquireFreeWorkflowAction } from "./free-workflow-lock.js";
import { handoffBlockReason } from "./handoff-guard.js";
import { claimOwnTurnWhenReady as claimOwnTurn, continueWhenIdle, releaseTurn, turnIdentity } from "./runs.js";
import type { TurnEnding } from "./settle-status.js";
import {
  activeTalkOf, commitSegment, failTalk, hangingTalks, openSegment, segmentEnding, speakingTurnOf,
  statementOf, talkOrphaned, talkTurnsOf, type TalkRow, type TalkTurnRow,
} from "./talk/segments.js";
import { alertLine, appendTaskTimeline, noticeLine, type TimelineLine } from "./task-timeline.js";
import { handUploads, type HandableUploads } from "./uploads.js";
import { id, now } from "./util.js";

type TaskRow = typeof tasks.$inferSelect;
const KIND = "discussion" as const;
/** 还归这场讨论管的两档：还在说、在写合稿。 */
const LIVE = ["running", "synthesizing"] as const;

/** 这条任务上此刻有没有一场讨论占着回合（还在说，或在写合稿）。 */
export async function discussionHolds(taskId: string): Promise<boolean> {
  return !!(await activeTalkOf(taskId, KIND, LIVE));
}

function attachmentsOf(talk: TalkRow): string[] {
  try {
    const parsed = JSON.parse(talk.attachments ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string" && !!item) : [];
  } catch {
    return [];
  }
}

/** 讨论的结构那几句（开始 / 轮到谁 / 说完 / 中止）：带着是哪一场，会话里那颗气泡按它认（web conversationDiscussionRows.ts）。 */
function note(talk: Pick<TalkRow, "id" | "taskId">, phase: "start" | "segment" | "end" | "aborted", text: string) {
  return appendTaskTimeline(talk.taskId, noticeLine({ kind: "discussion", discussionId: talk.id, phase }, text));
}

function roundsOf(talk: TalkRow): DiscussionRounds {
  return talk.untilAgreed ? "agreed" : (discussionRoundsOf(talk.exchanges) ?? 1);
}

function totalOf(talk: TalkRow): number {
  return discussionTotalSegments(roundsOf(talk), participantsOf(talk).length);
}

const pair = (order: readonly DiscussionParticipant[]) => order.map(discussionName).join(" 和 ");

/** 能不能在这条任务上开讨论：不能就说为什么（发送键上照这句灰着）。 */
export function discussionBlocker(task: TaskRow): string | null {
  if (task.mode !== "single" || task.parentId || task.reviewOf) return "只有普通任务能开讨论";
  if (task.workflowMode !== "free") return "这条任务是旧的预设工作流，开不了讨论";
  if (task.archived) return "归档任务不能开讨论";
  const handedOff = handoffBlockReason(task.handoff);
  if (handedOff) return handedOff;
  if (task.status === "running" || task.status === "queued") return "任务正在跑，这一轮结束后再开讨论";
  if (task.question || task.resumePrompt) return "任务正等着答复或续跑，处理完再开讨论";
  return null;
}

type GuestInput = { agentType?: unknown; executorId?: unknown; model?: unknown; reasoningEffort?: unknown };

async function participantsFor(raw: unknown, owner: string | null): Promise<DiscussionParticipant[]> {
  const list = Array.isArray(raw) ? raw as GuestInput[] : [];
  if (list.length !== DISCUSSION_SIZE) throw new Error("请选择两位讨论者");
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
  const order = list.map((item): DiscussionParticipant => {
    const agentType = item?.agentType as AgentType;
    if (!AGENT_TYPES.includes(agentType)) throw new Error(`认不出这个执行器：${String(agentType)}`);
    return { guestId: id(), agentType, executorId: text(item.executorId), model: text(item.model), reasoningEffort: text(item.reasoningEffort), host: false };
  });
  const scope = await executorScopeForOwner(owner);
  const targets = discussionTargets(order, scope.rows);
  const repeated = order[0]!.agentType === order[1]!.agentType;
  const conflict = duplicateDiscussionTarget(targets);
  if (conflict) throw new Error(conflict);
  // 同名 CLI 需要区分到具体配置。记下当时的名称，历史发言不随供应商改名。
  order.forEach((person, index) => {
    const { profile, model } = targets[index]!;
    if ((person.executorId && profile?.id !== person.executorId) || (profile && profile.type !== person.agentType)) {
      throw new Error(`请重新选择 ${person.agentType} 的执行器`);
    }
    person.executorId = profile?.id ?? null;
    person.model = model;
    if (!repeated) return;
    const provider = profile?.providerName || (profile?.providerId ? profile.name : "官方");
    person.label = `${person.agentType}@${provider} · ${model ?? "默认模型"}`;
  });
  if (!repeated) return order;
  const labels = order.map(discussionName);
  order.forEach((person, index) => {
    if (labels.indexOf(person.label!) !== labels.lastIndexOf(person.label!)) person.label += ` #${index + 1}`;
  });
  return order;
}

/** 本场 before 段之前的发言，按身份取出每一方上次发言以后听到的内容。 */
function spokenBefore(order: readonly DiscussionParticipant[], turns: readonly TalkTurnRow[], before: number, since?: string): SpokenSegment[] {
  const done = turns.filter((turn) => turn.status === "done" && turn.statement && turn.seq < before);
  const last = since ? done.filter((turn) => turn.side === since).at(-1)?.seq ?? 0 : 0;
  return done.filter((turn) => turn.seq > last)
    .map((turn) => ({ seq: turn.seq, speaker: discussionSpeakerName(order, turn.side), statement: turn.statement! }));
}

/** 第 seq 段交给谁说、交给它什么话。第一轮（各写各的）一律不带别人的发言。 */
export async function segmentPromptFor(taskId: string, talk: TalkRow, turn: TalkTurnRow): Promise<{ speaker: DiscussionParticipant; prompt: string }> {
  const order = participantsOf(talk);
  const speaker = order.find((item) => discussionSide(item) === turn.side)!;
  const blind = isBlindSeq(turn.seq, order.length);
  const turns = blind ? [] : await talkTurnsOf(talk.id);
  const prompt = discussionSegmentPrompt({
    taskId, topic: talk.topic ?? "", order, rounds: roundsOf(talk), seq: turn.seq, total: totalOf(talk), speaker,
    previous: blind ? [] : spokenBefore(order, turns, turn.seq, turn.side),
    background: backgroundOf(talk.background),
    record: blind ? null : await writeSpokenRecord(taskId, talk.id, String(turn.seq), spokenBefore(order, turns, turn.seq)),
  });
  return { speaker, prompt };
}

/** 每位讨论者只续自己的会话，第一轮各带一份附件。 */
export function segmentTurnOptions(speaker: DiscussionParticipant, blind: boolean, attachments: readonly string[]) {
  if (!speaker.guestId) throw new Error("缺少讨论者的会话身份");
  return {
    system: "run" as const,
    sideTurn: true,
    agent: speaker.agentType,
    turnSource: { role: "discussion", guestId: speaker.guestId } as const,
    executorId: speaker.executorId,
    model: speaker.model,
    reasoningEffort: speaker.reasoningEffort,
    withholdPeerNotice: true,
    ...(blind && attachments.length ? { attachments: [...attachments] } : {}),
  };
}

/** 起一段：按这一段该谁说挑执行器与会话。 */
async function launchSegment(task: TaskRow, talk: TalkRow, turn: TalkTurnRow, discussionStart?: TimelineLine): Promise<void> {
  const { speaker, prompt } = await segmentPromptFor(task.id, talk, turn);
  await note(talk, "segment", `讨论第 ${turn.seq}/${totalOf(talk)} 段：轮到 ${discussionName(speaker)}。`);
  bus.publish({ type: "task.review", taskId: task.id });
  continueWhenIdle(task.id, prompt, { ...segmentTurnOptions(speaker, isBlindSeq(turn.seq, participantsOf(talk).length), attachmentsOf(talk)), discussionStart },
    (error) => failDiscussion(talk, turn, `${discussionName(speaker)} 第 ${turn.seq} 段没能起跑（${error}）`));
}

/**
 * 推进这场讨论的一步（起第一段 / 换下一位 / 结束）。不变量：这一步要么真把下一回合交给了派发（之后
 * 起不来由派发的失败回调收），要么这场讨论当场收掉、写明原因——库里写着「在说 / 在写合稿」、却不会有任何回合
 * 来接的状态一刻都不留：它会一直占着这条任务（用户的话排着、再开讨论被拦），要等重启对账才收得掉。
 * 准备材料写盘失败、读写库出错、派发前抛错，都走这一个出口。
 */
async function advance(talk: TalkRow, step: () => Promise<void>): Promise<void> {
  try {
    await step();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`[navi] 讨论 ${talk.id} 推进出错:`, error);
    const fresh = (await db.select().from(freeReviewDebates).where(eq(freeReviewDebates.id, talk.id))).at(0) ?? talk;
    if (fresh.status === "synthesizing") await closeSynthesis(fresh.id, fresh.taskId, `合稿没能准备好（${reason}）`);
    else if (fresh.status === "running") await failDiscussion(fresh, await speakingTurnOf(fresh), `推进讨论时出错（${reason}）`);
  }
}

async function failDiscussion(talk: TalkRow, turn: TalkTurnRow | null, reason: string): Promise<void> {
  await failTalk(talk, turn, { endedNote: reason });
  await note(talk, "aborted", `讨论已中止：${reason}。可以再发起一次。`);
  bus.publish({ type: "task.review", taskId: talk.taskId });
  // 讨论期间用户发的话一直排着（pending-delivery-facts.ts）；断了就该放出去。
  const { flushPendingWhenTurnIdle } = await import("./pending-messages.js");
  flushPendingWhenTurnIdle(talk.taskId);
}

export const attachmentsIn = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && !!item) : [];

/**
 * 用户在回复框里按「开始讨论」。跟派审、辩论同级的原子互斥（占位身份 dispatch）：只查 DB status 挡不住
 * 「普通回合已 claim、status 还没落 running」那段窗口。
 */
export async function startDiscussion(
  taskId: string,
  input: { topic?: unknown; attachments?: unknown; rounds?: unknown; guests?: unknown },
  opts: { holdTurn?: boolean; handed?: HandableUploads } = {},
): Promise<{ discussionId: string }> {
  const topic = typeof input.topic === "string" ? input.topic.trim() : "";
  if (!topic) throw new Error("先写下要讨论什么");
  const rounds = discussionRoundsOf(input.rounds);
  if (!rounds) throw new Error("来回几轮只能是 1、2、3 轮或谈拢为止");
  const attachments = attachmentsIn(input.attachments);
  // 占到的那把锁的身份一路带到 finally（同辩论：按任务 id 还锁会撤掉后来者那把，见 turn-lock.ts）。
  const turnHold = opts.holdTurn ? await claimOwnTurn(taskId, "dispatch") : null;
  if (opts.holdTurn && !turnHold) throw new Error("任务回合正在进行，结束后再开讨论");
  try {
    if (!tryAcquireFreeWorkflowAction(taskId)) throw new Error("这条任务上正有别的操作在进行");
    try {
      if (await conflictHandoffQueued(taskId)) throw new Error(CONFLICT_QUEUED);
      const task = (await db.select().from(tasks).where(eq(tasks.id, taskId))).at(0);
      if (!task) throw new Error("任务不存在");
      const blocked = discussionBlocker(task);
      if (blocked) throw new Error(blocked);
      const order = await participantsFor(input.guests, task.ownerUserId);
      if (await discussionHolds(taskId)) throw new Error("这条任务上已经在讨论了");
      const { activeDebateOf } = await import("./free-review-debate.js");
      if (await activeDebateOf(taskId)) throw new Error("审查意见辩论正在进行，说完再开讨论");
      if (await adviceHolds(taskId)) throw new Error(ADVICE_BUSY);
      const reviewing = (await db.select({ id: freeReviewRuns.id }).from(freeReviewRuns)
        .where(and(eq(freeReviewRuns.taskId, taskId), eq(freeReviewRuns.status, "reviewing")))).at(0);
      if (reviewing) throw new Error("审查正在进行，审完再开讨论");

      const discussionId = id();
      const background = await snapshotDiscussionBackground(taskId, discussionId);
      const at = now();
      const talk: typeof freeReviewDebates.$inferInsert = {
        id: discussionId, kind: KIND, roundId: "", runId: "", round: 0, taskId, status: "running",
        exchanges: rounds === "agreed" ? 0 : rounds, untilAgreed: rounds === "agreed", currentSeq: 1,
        topic, participants: JSON.stringify(order), attachments: JSON.stringify(attachments), background: JSON.stringify(background),
        startedAt: at, updatedAt: at, finishedAt: null,
      };
      await db.transaction(async (transaction) => {
        await transaction.insert(freeReviewDebates).values(talk);
        await handUploads(opts.handed, taskId, transaction);
      }, { behavior: "immediate" });
      const row = { verdict: null, outcome: null, endedNote: null, ...talk } as TalkRow;
      // 落库之后的每一步都在推进护栏里：出了错这一场记成断了（气泡上写为什么），不留一场没人说话的讨论占着任务。
      await advance(row, async () => {
        // 会话里那颗气泡从这一句起头（web conversationDiscussionRows.ts 按它带的讨论身份认），所以排在最前：
        // 后面哪一步出了错，中止那一句也落在这颗气泡里。读不到的旧记录在这一句里也写上。
        const lost = background.filter((item) => !item.path).length;
        const start = noticeLine({ kind: "discussion", discussionId, phase: "start" },
          `开始讨论：${pair(order)}，${discussionRoundsLabel(rounds)}。` + (lost ? `之前有 ${lost} 份对话记录读不到，讨论的背景里没有它们。` : ""));
        // 新建任务以讨论开头时还没有可写的会话，第一段起跑时补上气泡起点。
        const recorded = await appendTaskTimeline(taskId, start);
        await launchSegment(task, row, await openSegment(row, 1, discussionSide(order[0]!)), recorded ? undefined : start);
      });
      return { discussionId: talk.id };
    } finally {
      releaseFreeWorkflowAction(taskId);
    }
  } finally {
    if (turnHold) releaseTurn(taskId, turnHold);
  }
}

/**
 * 讨论里的一段交卷（MCP `debate_reply`，跟辩论共用一个工具：路由按此刻在进行的是哪一种分流）。只落库，
 * 不推进（推进在结算里，见 talk/segments.ts ③）。
 */
export async function submitDiscussionStatement(
  taskId: string,
  input: { summary?: unknown; statement?: unknown; agreed?: unknown },
  caller: { turnToken: string | null },
): Promise<{ seq: number; speaker: string; blind: boolean; agreed: boolean | null; agreedIgnored: boolean }> {
  const statement = statementOf(input.statement);
  const summary = plainSummaryOf(input.summary, "summary", "用户靠逐段的这一句看懂这场讨论谈到哪了，别让他为了一句结论去读完所有发言");
  const talk = await activeTalkOf(taskId, KIND);
  if (!talk) throw new Error("当前没有正在进行的讨论");
  const turn = await speakingTurnOf(talk);
  if (!turn || turn.status !== "speaking") throw new Error("这一段发言已经交过卷了");
  // 交卷的必须是此刻这一回合（旁路回合、令牌对得上），而这一回合实际起跑的正是这一段该说的那一位——都读回合身份
  // （起跑时和令牌一起绑上的，turn-lock.ts `bindTurnToken`），不去会话表里按时间排谁最近。
  const current = turnIdentity(taskId);
  const order = participantsOf(talk);
  const speaker = speakerAt(order, turn.seq);
  if (!current || current.role !== "side" || !current.token || current.token !== caller.turnToken
    || current.agent !== speaker.agentType || current.discussionGuestId !== speaker.guestId || discussionSide(speaker) !== turn.side) {
    throw new Error(`这一段轮到 ${discussionName(speaker)} 发言，只有它这一段的回合能交卷`);
  }
  const blind = isBlindSeq(turn.seq, order.length);
  const agreed = blind ? null : input.agreed === true;
  if (!await commitSegment(turn, { summary, statement, agreed })) throw new Error("这一段发言已经交过卷了");
  bus.publish({ type: "task.review", taskId });
  return { seq: turn.seq, speaker: turn.side, blind, agreed, agreedIgnored: blind && input.agreed !== undefined };
}

async function finishTalking(talk: TalkRow, agreed: boolean, turns: TalkTurnRow[]): Promise<void> {
  const at = now();
  await db.update(freeReviewDebates).set({
    status: "finished", outcome: agreed ? "agreed" : "rounds", updatedAt: at, finishedAt: at,
  }).where(eq(freeReviewDebates.id, talk.id));
  await note(talk, "end", `讨论结束：${pair(participantsOf(talk))} 谈了 ${turns.length} 段，${agreed ? "谈拢了" : "没谈拢"}。`);
  bus.publish({ type: "task.review", taskId: talk.taskId });
  const { flushPendingWhenTurnIdle } = await import("./pending-messages.js");
  flushPendingWhenTurnIdle(talk.taskId);
}

/** 合稿那一回合收尾（或根本没起来）：这场讨论到此为止。 */
async function closeSynthesis(talkId: string, taskId: string, reason: string | null): Promise<void> {
  const at = now();
  await db.update(freeReviewDebates).set({ status: "finished", endedNote: reason, updatedAt: at, finishedAt: at })
    .where(eq(freeReviewDebates.id, talkId));
  // 带着是哪一场：删掉整场讨论时按它认（discussion-delete.ts）。
  if (reason) await appendTaskTimeline(taskId, alertLine(`${reason}。讨论的记录都在，可以让它照着记录重写，或者再讨论一次。`, { discussionId: talkId }));
  bus.publish({ type: "task.review", taskId });
  const { flushPendingWhenTurnIdle } = await import("./pending-messages.js");
  flushPendingWhenTurnIdle(taskId);
}

/**
 * 讨论里一个回合结束时的结算：换人说 / 结束 / 中止。由 `afterSettlement` 在所有
 * 别的结算**之前**调——讨论的每一段都是旁路回合，交给审查那一路会被当成普通回合去消费预约、推审查链。
 *
 * 返回 true = 这一回合归讨论，已经收掉，调用方不要再走别的结算。审查者回合（role=reviewer）一律不认。
 */
export async function settleDiscussionTurn(taskId: string, turnOk: boolean, role: string, ending?: TurnEnding): Promise<boolean> {
  if (role === "reviewer") return false;
  const talk = await activeTalkOf(taskId, KIND, LIVE);
  if (!talk) return false;
  await advance(talk, () => settleTalk(taskId, talk, turnOk, ending));
  return true;
}

function breakReason(ending?: TurnEnding): string {
  if (ending?.stopped) return ending.stopped === "paused" ? "被暂停" : "被停下";
  if (ending?.broke) return `失败（${ending.broke}）`;
  return ending ? "异常结束" : "被停下或异常结束";
}

async function settleTalk(taskId: string, talk: TalkRow, turnOk: boolean, settled?: TurnEnding): Promise<void> {
  if (talk.status === "synthesizing") {
    await closeSynthesis(talk.id, taskId, turnOk ? null : `合稿${breakReason(settled)}`);
    return;
  }
  const ending = await segmentEnding(talk, turnOk);
  if (ending.kind === "missing") {
    await failDiscussion(talk, null, "找不到正在说的那一段");
    return;
  }
  const turn = ending.turn;
  const order = participantsOf(talk);
  if (ending.kind === "stopped") {
    await failDiscussion(talk, turn, `${discussionSpeakerName(order, turn.side)} 第 ${turn.seq} 段${breakReason(settled)}`);
    return;
  }
  if (ending.kind === "silent") {
    await failDiscussion(talk, turn, `${discussionSpeakerName(order, turn.side)} 第 ${turn.seq} 段说完没有交卷`);
    return;
  }
  const task = (await db.select().from(tasks).where(eq(tasks.id, taskId))).at(0);
  if (!task) return;
  const turns = await talkTurnsOf(talk.id);
  const agreed = discussionAgreed(turns.map((item) => ({ seq: item.seq, speaker: item.side, agreed: item.agreed, status: item.status })),
    order.map(discussionSide));
  if (agreed || turn.seq >= totalOf(talk)) {
    await finishTalking(talk, agreed, turns);
    return;
  }
  const seq = turn.seq + 1;
  const next = await openSegment(talk, seq, discussionSide(speakerAt(order, seq)));
  await launchSegment(task, { ...talk, currentSeq: seq }, next);
}

/**
 * 启动对账（同 `reconcileFreeReviewDebates`，排在 reattach 之后）：进程死在两段之间、或死在合稿之前，
 * 这场讨论会永远挂着，用户发的话也一直排着出不去。
 */
export async function reconcileDiscussions(): Promise<void> {
  for (const talk of await hangingTalks(KIND, LIVE)) {
    if (!await talkOrphaned(talk)) continue;
    if (talk.status === "synthesizing") await closeSynthesis(talk.id, talk.taskId, "服务重启时合稿还没写完");
    else await failDiscussion(talk, await speakingTurnOf(talk), "服务重启时这一段已经没有回合在跑");
  }
}

/** 这条任务上开过的讨论，读成对外的形状（状态快照用），按开始时间排。 */
export async function discussionViews(taskId: string): Promise<TaskDiscussion[]> {
  const talks = await db.select().from(freeReviewDebates)
    .where(and(eq(freeReviewDebates.taskId, taskId), eq(freeReviewDebates.kind, KIND)))
    .orderBy(asc(freeReviewDebates.startedAt));
  return Promise.all(talks.map(async (talk): Promise<TaskDiscussion> => ({
    id: talk.id,
    status: talk.status as TaskDiscussion["status"],
    topic: talk.topic ?? "",
    rounds: roundsOf(talk),
    participants: participantsOf(talk),
    attachments: attachmentsOf(talk),
    lostBackground: backgroundOf(talk.background).filter((item) => !item.path)
      .map((item) => ({ agentType: item.agentType, role: item.role })),
    turns: (await talkTurnsOf(talk.id)).map((turn) => ({
      seq: turn.seq,
      speaker: turn.side,
      summary: turn.summary ?? null,
      statement: turn.statement ?? "",
      agreed: turn.agreed ?? null,
      status: turn.status as "speaking" | "done" | "error",
      startedAt: turn.startedAt,
      endedAt: turn.endedAt,
    })),
    outcome: (talk.outcome as TaskDiscussion["outcome"]) ?? null,
    note: talk.endedNote ?? null,
    startedAt: talk.startedAt,
    finishedAt: talk.finishedAt,
  })));
}
