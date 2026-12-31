// 最终意见从讨论及其发言按需生成。接力保留同一批 id，执行上下文的回执才仍指向原来的讨论。
import { and, asc, eq, inArray } from "drizzle-orm";
import { basename, join } from "node:path";
import { db } from "./db/index.js";
import { freeReviewDebates as talks, freeReviewDebateTurns as turns } from "./db/schema.js";
import { backgroundOf, dirOf, type BackgroundFile } from "./discussion-background.js";
import { HandoffError } from "./handoff-types.js";

type Segment = Omit<typeof turns.$inferSelect, "debateId">;
export type HandoffDiscussion = Omit<typeof talks.$inferSelect,
  "taskId" | "kind" | "roundId" | "runId" | "round" | "verdict" | "background"> & {
  background: BackgroundFile[];
  turns: Segment[];
};

const forTask = (taskId: string) => and(eq(talks.taskId, taskId), eq(talks.kind, "discussion"));

function backgroundNames(raw: string | null) {
  return backgroundOf(raw).map(file => ({ ...file, path: file.path ? basename(file.path) : null }));
}

export async function discussionInventory(taskId: string) {
  const rows = await db.select({ id: talks.id, background: talks.background }).from(talks).where(forTask(taskId));
  return new Map(rows.map(row => [
    row.id, new Set(backgroundNames(row.background).flatMap(file => file.path ? [file.path] : [])),
  ]));
}

export async function collectDiscussions(taskId: string): Promise<HandoffDiscussion[]> {
  const rows = await db.select().from(talks).leftJoin(turns, eq(turns.debateId, talks.id))
    .where(forTask(taskId)).orderBy(asc(talks.startedAt), asc(turns.seq));
  const byId = new Map<string, HandoffDiscussion>();
  for (const { free_review_debates: talk, free_review_debate_turns: turn } of rows) {
    if (talk.status !== "finished" && talk.status !== "failed") {
      throw new HandoffError("讨论尚未结束，请等讨论结束或停止后再接力", 409);
    }
    let item = byId.get(talk.id);
    if (!item) {
      const { taskId, kind, roundId, runId, round, verdict, background, ...history } = talk;
      item = {
        ...history, turns: [],
        background: backgroundNames(background),
      };
      byId.set(talk.id, item);
    }
    if (turn) {
      const { debateId, ...segment } = turn;
      item.turns.push(segment);
    }
  }
  return [...byId.values()];
}

export function discussionUploadTexts(items: HandoffDiscussion[] = []): string[] {
  return items.flatMap(item => [
    item.topic, item.attachments, ...item.turns.flatMap(turn => [turn.summary, turn.statement]),
  ]).filter((text): text is string => !!text);
}

type Rewrite = (value: string | null) => string | null;
export function rewriteDiscussionUploads(items: HandoffDiscussion[] | undefined, plain: Rewrite, json: Rewrite) {
  for (const item of items ?? []) {
    item.topic = plain(item.topic);
    item.attachments = json(item.attachments);
    for (const turn of item.turns) {
      turn.summary = plain(turn.summary);
      turn.statement = plain(turn.statement);
    }
  }
}

const isText = (v: unknown): v is string => typeof v === "string";
const nullableText = (v: unknown) => v === null || isText(v);
const safeId = (v: unknown) => isText(v) && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;

function validArray(raw: string | null, check: (entry: unknown) => boolean): boolean {
  if (raw === null) return true;
  if (!isText(raw)) return false;
  try {
    const list = JSON.parse(raw);
    return Array.isArray(list) && list.every(check);
  } catch { return false; }
}

function participant(value: unknown) {
  if (!value || typeof value !== "object") return false;
  const p = value as Record<string, unknown>;
  return isText(p.agentType) && (p.guestId == null || isText(p.guestId)) && (p.label == null || isText(p.label));
}

export function validateDiscussions(items: HandoffDiscussion[] | undefined) {
  if (items === undefined) return;
  if (!Array.isArray(items)) throw new HandoffError("讨论列表非法");
  for (const item of items) {
    if (!item || !safeId(item.id) || !["finished", "failed"].includes(item.status)
      || typeof item.untilAgreed !== "boolean" || !positive(item.currentSeq)
      || !(positive(item.exchanges) || (item.untilAgreed && item.exchanges === 0))
      || !isText(item.startedAt) || !isText(item.updatedAt) || !nullableText(item.finishedAt)
      || !nullableText(item.topic) || !nullableText(item.endedNote)
      || (item.outcome !== null && item.outcome !== "agreed" && item.outcome !== "rounds")
      || !validArray(item.participants, participant) || !validArray(item.attachments, isText)
      || !Array.isArray(item.background) || !item.background.every(file => file && isText(file.agentType)
        && isText(file.role) && safeId(file.sessionId)
        && (file.path === null || (isText(file.path) && /^[A-Za-z0-9_-]+\.md$/.test(file.path))))
      || !Array.isArray(item.turns) || !item.turns.every(turn => turn && safeId(turn.id) && positive(turn.seq)
        && isText(turn.side) && nullableText(turn.summary) && nullableText(turn.statement)
        && ["done", "error", "speaking"].includes(turn.status) && isText(turn.startedAt)
        && nullableText(turn.endedAt) && (turn.agreed === null || typeof turn.agreed === "boolean"))) {
      throw new HandoffError("讨论记录或发言非法");
    }
  }
}

type Store = Pick<typeof db, "select" | "delete" | "insert">;

export async function clearDiscussions(tx: Store, taskId: string) {
  const ids = tx.select({ id: talks.id }).from(talks).where(forTask(taskId));
  await tx.delete(turns).where(inArray(turns.debateId, ids));
  await tx.delete(talks).where(forTask(taskId));
}

export async function importDiscussions(tx: Store, taskId: string, items: HandoffDiscussion[] | undefined, returning: boolean) {
  // 老版本没传讨论，不覆盖原存档；明确的空数组则表示持有机已经删光。
  if (items === undefined) return;
  if (returning) await clearDiscussions(tx, taskId);
  for (const { turns: segments, background, ...item } of items) {
    // 删除消息时还会改写背景副本，只关联本机这场讨论目录里的文件。
    const local = background.map(file => ({
      ...file, path: file.path && join(dirOf(taskId, item.id), "background", file.path),
    }));
    await tx.insert(talks).values({
      ...item, taskId, kind: "discussion", round: 0, roundId: "", runId: "", verdict: null,
      background: JSON.stringify(local),
    });
    if (segments.length) await tx.insert(turns).values(segments.map(turn => ({ ...turn, debateId: item.id })));
  }
}
