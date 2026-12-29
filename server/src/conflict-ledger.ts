// 「把冲突交给任务自己去解」的那份账，只此一份：验收撞冲突、用户点「解决」、几条前置合不到一起，
// 三种来路都记在这里（表的说明在 db/schema-merge-conflict.ts）。
//
// 这里只有读写。谁推进它：
//   · accept-conflict.ts / prerequisite-conflict.ts 登记；
//   · conflict-delivery.ts 投递（queued → delivering → delivered，或 failed）；
//   · conflict-settle.ts 在那一轮结束后定论（resolved / ended），欠着的重新审查也在那边补。
// 每一步都带着「从哪几档来」做比较并交换：迟到的回执、停止键和结算撞在一起时，先落定的算。
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "./db/index.js";
import { conflictHandoffs } from "./db/schema.js";
import type { ConflictParty } from "./db/schema-merge-conflict.js";
import { id as newId, now } from "./util.js";

export type { ConflictParty } from "./db/schema-merge-conflict.js";
export type ConflictHandoffRow = typeof conflictHandoffs.$inferSelect;
export type ConflictPhase = ConflictHandoffRow["phase"];

/** 在办的那几档：一个任务同时至多一份。 */
export const ACTIVE_PHASES: ConflictPhase[] = ["queued", "delivering", "delivered", "review_due"];
export const isActivePhase = (phase: ConflictPhase): boolean => ACTIVE_PHASES.includes(phase);

/** 登记一份（还没送）。这个任务已经有一份在办就返回 null，调用方不许再叫醒一次。 */
export async function openConflictHandoff(input: {
  taskId: string; kind: ConflictHandoffRow["kind"]; sourceCommit: string | null; others: ConflictParty[]; files: string[];
  prompt: string; reviewRunId?: string | null;
}): Promise<ConflictHandoffRow | null> {
  const at = now();
  const row = (await db.insert(conflictHandoffs)
    .values({ id: `conflict-${newId()}`, reviewRunId: null, ...input, phase: "queued", createdAt: at, updatedAt: at })
    .onConflictDoNothing().returning()).at(0);
  return row ?? null;
}

export async function conflictHandoff(id: string): Promise<ConflictHandoffRow | null> {
  return (await db.select().from(conflictHandoffs).where(eq(conflictHandoffs.id, id))).at(0) ?? null;
}

export async function activeConflictHandoff(taskId: string): Promise<ConflictHandoffRow | null> {
  return (await db.select().from(conflictHandoffs)
    .where(and(eq(conflictHandoffs.taskId, taskId), inArray(conflictHandoffs.phase, ACTIVE_PHASES)))).at(0) ?? null;
}

export const CONFLICT_QUEUED = "已经交给它解冲突了，还没开始；等它解完再操作";

/** 登记了、还没起跑的那一份：这时起审查、讨论或顾问，两边会抢同一个回合。起跑之后回合锁自己挡得住。 */
export async function conflictHandoffQueued(taskId: string): Promise<boolean> {
  return (await activeConflictHandoff(taskId))?.phase === "queued";
}

export async function activeConflictHandoffs(): Promise<ConflictHandoffRow[]> {
  return db.select().from(conflictHandoffs).where(inArray(conflictHandoffs.phase, ACTIVE_PHASES));
}

/** 往前推一步，只在它还停在 `from` 那几档时成立。没推动返回 null。 */
export async function moveConflictHandoff(id: string, from: ConflictPhase[],
  patch: Partial<Pick<ConflictHandoffRow, "phase" | "note" | "attempts" | "sourceCommit" | "others">>): Promise<ConflictHandoffRow | null> {
  return (await db.update(conflictHandoffs).set({ ...patch, updatedAt: now() })
    .where(and(eq(conflictHandoffs.id, id), inArray(conflictHandoffs.phase, from))).returning()).at(0) ?? null;
}

/** 还没送出去就作废的一份（登记之后、送之前局面已经变了）：不留在账上，不算「叫醒过」。 */
export async function dropConflictHandoff(id: string): Promise<void> {
  await db.delete(conflictHandoffs).where(and(eq(conflictHandoffs.id, id), eq(conflictHandoffs.phase, "queued")));
}

/** 每个任务最近那一份（目标分支冲突那一种和前置那一种一起比先后）。 */
export async function latestConflictHandoffs(taskIds: string[]): Promise<Map<string, ConflictHandoffRow>> {
  const out = new Map<string, ConflictHandoffRow>();
  if (!taskIds.length) return out;
  const rows = await db.select().from(conflictHandoffs).where(inArray(conflictHandoffs.taskId, taskIds))
    .orderBy(desc(conflictHandoffs.createdAt), desc(sql`rowid`));
  for (const row of rows) if (!out.has(row.taskId)) out.set(row.taskId, row);
  return out;
}

/** 写进句子里的名字：任务自带「」，分支名两边留空格。 */
export const partyLabel = (party: ConflictParty): string => party.kind === "target" ? ` ${party.name} ` : party.name;

export const targetPartyId = (branch: string): string => `branch:${branch}`;

/**
 * 这几方之间已经为前置冲突叫醒过谁：`resolver` 跟 `others` 里任何一方同在一份账上的最近那一份，不看当时是谁
 * 去解的、也不看两边现在停在哪个提交 —— 同一对提交不交第二次、解完又和同一方撞上也不再循环，是同一条判据。
 */
export async function earlierPrerequisiteHandoff(resolver: string, others: string[]): Promise<ConflictHandoffRow | null> {
  const rows = await db.select().from(conflictHandoffs).where(and(eq(conflictHandoffs.kind, "prerequisite"),
    inArray(conflictHandoffs.taskId, [resolver, ...others]))).orderBy(desc(conflictHandoffs.createdAt), desc(sql`rowid`));
  return rows.find((row) => {
    const parties = [row.taskId, ...row.others.map((party) => party.id)];
    return parties.includes(resolver) && others.some((other) => parties.includes(other));
  }) ?? null;
}
