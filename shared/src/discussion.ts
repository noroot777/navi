// 两个独立的讨论会话，按选择顺序发言。旧记录可能包含主执行器或三方，读取时保留原来的身份和顺序。
import type { AgentType } from "./index.ts";
import { effectiveModel, selectedExecutorProfile } from "./executor-overrides.ts";

/** 来回几轮：1 / 2 / 3 轮，或谈拢为止（封顶 `DISCUSSION_UNTIL_AGREED_CAP` 轮）。 */
export type DiscussionRounds = 1 | 2 | 3 | "agreed";
export const DISCUSSION_ROUND_CHOICES: readonly DiscussionRounds[] = [1, 2, 3, "agreed"];
/** 「谈拢为止」最多说几轮：说到这儿还没谈拢就照「到了轮数」收，保留双方意见。 */
export const DISCUSSION_UNTIL_AGREED_CAP = 6;
export const DISCUSSION_SIZE = 2;

export function discussionRoundsLabel(rounds: DiscussionRounds): string {
  return rounds === "agreed" ? "谈拢为止" : `${rounds} 轮`;
}

/** 请求体里那一格：认得的就用，其余一律退回 null（调用方决定报错还是用默认）。 */
export function discussionRoundsOf(raw: unknown): DiscussionRounds | null {
  if (raw === "agreed") return "agreed";
  const value = Number(raw);
  return value === 1 || value === 2 || value === 3 ? value : null;
}

export interface DiscussionParticipant {
  /** 每场每方的独立会话身份。早期记录可能只存了 agentType。 */
  guestId?: string;
  label?: string;
  agentType: AgentType;
  executorId: string | null;
  model: string | null;
  reasoningEffort: string | null;
  /** 兼容旧讨论中的主执行器。新讨论双方均为 false。 */
  host: boolean;
}

/** 独立双人讨论有各自的会话身份，旧版含主执行器的讨论仍按旧记录展示。 */
export function isDiscussionPair(people: readonly DiscussionParticipant[]): boolean {
  return people.length === DISCUSSION_SIZE && people.every(p => p?.guestId && !p.host);
}

export function discussionSide(person: DiscussionParticipant): string {
  return person.guestId ?? person.agentType;
}

export function discussionName(person: DiscussionParticipant): string {
  return person.label ?? person.agentType;
}

export function discussionSpeakerName(order: readonly DiscussionParticipant[], side: string): string {
  const person = order.find((item) => discussionSide(item) === side);
  return person ? discussionName(person) : side;
}

type Target = Pick<DiscussionParticipant, "agentType" | "executorId" | "model">;
type Profile = { id: string; type: string; isDefault: boolean; model?: string | null; providerModel?: string | null };

/** 跟随默认与显式点中同一配置，解析之后才看得出是重复选择。 */
export function discussionTargets<T extends Profile>(people: readonly Target[], profiles: readonly T[]) {
  return people.map((person) => {
    const profile = selectedExecutorProfile(person, profiles);
    const model = effectiveModel(person.model, profile?.model, profile?.providerModel);
    const key = JSON.stringify([person.agentType, profile?.id ?? null, model]);
    return { profile, model, key };
  });
}

export function duplicateDiscussionTarget(targets: readonly { key: string }[]): string | null {
  return new Set(targets.map((item) => item.key)).size === targets.length
    ? null : "参与者的执行器和模型相同，请换一个供应商或模型";
}

/** 一场最多几段：轮数 × 人数（谈拢为止按封顶算）。 */
export function discussionTotalSegments(rounds: DiscussionRounds, people: number): number {
  return (rounds === "agreed" ? DISCUSSION_UNTIL_AGREED_CAP : rounds) * people;
}

/** 第 seq 段（从 1 起）由谁说：按发言顺序轮着来。 */
export function speakerAt<T>(order: readonly T[], seq: number): T {
  return order[(seq - 1) % order.length]!;
}

/** 第 seq 段是不是第一轮：各写各的，写的时候看不到别人这一场说了什么。 */
export function isBlindSeq(seq: number, people: number): boolean {
  return seq <= people;
}

/**
 * 说到这儿算不算谈拢了：**每一方**最新交过的那一段都表态「和各方最新的说法一致」。
 *
 * 第一轮各写各的，谈不上一致，那几段不算表态。
 */
export function discussionAgreed(
  turns: readonly { seq: number; speaker: string; agreed: boolean | null; status: string }[],
  speakers: readonly string[],
): boolean {
  const people = speakers.length;
  if (!people) return false;
  const latest = new Map<string, { seq: number; agreed: boolean | null }>();
  for (const turn of turns) {
    if (turn.status !== "done" || isBlindSeq(turn.seq, people)) continue;
    const seen = latest.get(turn.speaker);
    if (!seen || seen.seq < turn.seq) latest.set(turn.speaker, turn);
  }
  return speakers.every((speaker) => latest.get(speaker)?.agreed === true);
}

export type DiscussionStatus = "running" | "synthesizing" | "finished" | "failed";
/** 怎么结束的：谈拢了 / 说满了轮数还没谈拢。 */
export type DiscussionOutcome = "agreed" | "rounds";
export type DiscussionTurnStatus = "speaking" | "done" | "error";

export interface DiscussionTurn {
  seq: number;
  /** 说这一段的那一方（discussionSide）。 */
  speaker: string;
  /** 交卷时它自己写的那一句（写给用户看）；还没交卷为 null。 */
  summary: string | null;
  /** 完整发言；还没交卷（speaking/error）时为空串。 */
  statement: string;
  /** 它表态「谈拢了」；第一轮与没表态为 null。 */
  agreed: boolean | null;
  status: DiscussionTurnStatus;
  startedAt: string;
  endedAt: string | null;
}

/** 一份读不到的旧对话记录：是谁的（审查者那几条 role 不是 single）。 */
export interface DiscussionLostRecord {
  agentType: string;
  role: string;
}

export interface TaskDiscussion {
  id: string;
  /** synthesizing 仅出现在旧版合稿过程中。 */
  status: DiscussionStatus;
  topic: string;
  rounds: DiscussionRounds;
  /** 按发言顺序，发起时确定。 */
  participants: DiscussionParticipant[];
  /** 发起时附的图和文件：各方第一段都带上，会话里发起那一句也照它摆。 */
  attachments: string[];
  /**
   * 发起那一刻读不到的旧对话记录（被清理了，或没跟着任务搬过来）：讨论的背景里没有它们。各方的提示词里写明了，
   * 用户这边由气泡展开、「审议」格和完整记录照它写一句，不靠各方自己在发言里转述。没有为空。
   */
  lostBackground: DiscussionLostRecord[];
  turns: DiscussionTurn[];
  outcome: DiscussionOutcome | null;
  /** 断了 / 合稿没写完时那一句；正常走完为 null。 */
  note: string | null;
  startedAt: string;
  finishedAt: string | null;
}

/** 发起一场讨论（POST /tasks/:id/discussions）。 */
export interface DiscussionStartInput {
  topic: string;
  attachments?: string[];
  rounds: DiscussionRounds;
  /** 用户选定的两位讨论者，独立于任务执行器。 */
  guests: Pick<DiscussionParticipant, "agentType" | "executorId" | "model" | "reasoningEffort">[];
}
