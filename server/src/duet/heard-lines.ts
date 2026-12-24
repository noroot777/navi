// 讨论者已经收下的那几句人话，怎么落进讨论记录。
//
// 「收下了」是定论，写不写得进讨论记录是本地欠账，两件事分开（同 delivery-lease.ts 的 conclusion / owed）。混在一起的话，
// 记录那一下没写成就会让这一轮白说、让这句话看上去还欠着，恢复之后又拿同一句话去问一遍。所以定论一出就记在 held 里，
// 从这一刻起谁都不再当它欠着（pending-note.ts owedNote），记录按这个次序补：
//   写进 transcript.jsonl —— 完整的那一行带着这句话的 id，本身就是凭据（只写进半截的不算，transcript-file.ts）；
//   写不进去 → 跟「不再欠」同一笔落进 tasks.duet_heard_lines，重启也认得，补到写成为止；
//   两边都写不进去 → 留在 held 里按退避接着补。这时进程再没了，还有起跑前盖的那个记号（pending-note.ts markAsking）：
//     开机不当成没送到自己重问，交给人定。
import { eq, isNotNull } from "drizzle-orm";
import { bus } from "../bus.js";
import { db, dbClient } from "../db/index.js";
import { tasks } from "../db/schema.js";
import { now } from "../util.js";
import { appendRow, readRows, rewriteRows } from "./transcript-file.js";

export interface UserLine { round: number; speaker: "user"; text: string; at: string; target?: "A" | "B"; kind: "inject" | "ask"; noteId?: string }
type HeardLine = UserLine & { noteId: string };

const held = new Map<string, Map<string, HeardLine>>();

/** 讨论记录里有这一句完整的一行 = 讨论者收下过。读不了往外抛：当成「没写过」就会再说一遍。 */
function recorded(taskId: string, noteId: string): boolean {
  return readRows(taskId).some((row) => row?.speaker === "user" && row.noteId === noteId);
}

/**
 * 人说的这一句排在哪儿：它起的那一轮的发言前面。回执迟到、补写晚了，那一轮可能已经答完落盘；接在末尾就成了先答后问，
 * 而且谁按次序读这份记录谁就跟着错（「我说过的话」取回复、重试取最后一句）。重新开场后轮次从 1 重来，只在最后那一场里找。
 */
function placed(rows: readonly any[], line: UserLine): any[] {
  let at = rows.length;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row?.type || typeof row?.round !== "number") continue; // 开门、起跑这些不是发言
    if (row.round < line.round) break;
    if (row.round === line.round && row.speaker !== "user") at = index;
  }
  return [...rows.slice(0, at), line, ...rows.slice(at)];
}

/** 从读到写回之间不许有 await：别处落的行会被盖掉。 */
function write(taskId: string, line: UserLine): void {
  const rows = placed(readRows(taskId), line);
  if (rows.at(-1) === line) appendRow(taskId, line);
  else rewriteRows(taskId, rows);
}

/** 讨论者收下过这一句。 */
export function heard(taskId: string, noteId: string): boolean {
  return !!held.get(taskId)?.has(noteId) || recorded(taskId, noteId);
}

const linesOf = (raw: string | null | undefined): HeardLine[] => raw ? JSON.parse(raw) as HeardLine[] : [];

/** 这一句不再欠了，同一笔记下「记录里还缺它」（写进去了就划掉）。返回 false = 任务已经没了。 */
function persist(taskId: string, line: HeardLine, missing: boolean): Promise<boolean> {
  return db.transaction(async (transaction) => {
    const row = (await transaction.select({ note: tasks.duetPendingNote, lines: tasks.duetHeardLines }).from(tasks).where(eq(tasks.id, taskId))).at(0);
    if (!row) return false;
    const lines = [...linesOf(row.lines).filter((other) => other.noteId !== line.noteId), ...(missing ? [line] : [])];
    const settled = row.note && (JSON.parse(row.note) as { id: string }).id === line.noteId;
    await transaction.update(tasks)
      .set({ duetHeardLines: lines.length ? JSON.stringify(lines) : null, ...(settled ? { duetPendingNote: null } : {}) })
      .where(eq(tasks.id, taskId));
    return true;
  }, { behavior: "immediate" });
}

function forget(taskId: string, noteId: string): void {
  const lines = held.get(taskId);
  lines?.delete(noteId);
  if (!lines?.size) held.delete(taskId);
}

/** 从不抛：收下了就是收下了，这里出的错只影响记录什么时候补上。 */
async function settle(taskId: string, line: HeardLine, tries: number): Promise<void> {
  if (dbClient.closed) return;
  held.set(taskId, (held.get(taskId) ?? new Map<string, HeardLine>()).set(line.noteId, line));
  try {
    if (!recorded(taskId, line.noteId)) write(taskId, line);
  } catch (error) {
    const exists = await persist(taskId, line, true).catch((failure) => {
      console.warn(`[navi] 讨论 ${taskId} 收下的那句也没能记进库里:`, failure);
      return true;
    });
    if (!exists) return forget(taskId, line.noteId);
    const wait = Math.min(200 * 2 ** Math.min(tries, 8), 30_000);
    console.warn(`[navi] 讨论 ${taskId} 收下的那句没写进讨论记录，${wait}ms 后接着补（不会再问一遍）:`, error);
    setTimeout(() => void settle(taskId, line, tries + 1), wait).unref();
    return;
  }
  // 记录里那一行就是凭据，这一笔没写成不影响结论。
  await persist(taskId, line, false).catch((error) => console.warn(`[navi] 讨论 ${taskId} 谈过的那句没清掉:`, error));
  forget(taskId, line.noteId);
}

/** 讨论者收下了人说的这一句。`noteId` = 它在 pending-note.ts 里的身份；没有的不欠账，记录尽力而为。 */
export async function recordUserTurn(taskId: string, said: Omit<UserLine, "speaker" | "at">): Promise<void> {
  const { round, text, target, kind, noteId } = said;
  const line: UserLine = { round, speaker: "user", text, at: now(), target, kind, noteId };
  bus.publish({ type: "duet.user", taskId, round, text, at: line.at, target, kind });
  if (noteId) return settle(taskId, { ...line, noteId }, 0);
  try { write(taskId, line); } catch { /* best effort */ }
}

/** 收下了、还在补进讨论记录的。这当中可能刚好补上，跟记录合到一起时用 withUnrecorded 去重。 */
export async function unrecordedLines(taskId: string): Promise<UserLine[]> {
  const row = (await db.select({ lines: tasks.duetHeardLines }).from(tasks).where(eq(tasks.id, taskId))).at(0);
  const lines = new Map([...linesOf(row?.lines).map((line) => [line.noteId, line] as const), ...(held.get(taskId) ?? [])]);
  return [...lines.values()];
}

/** 从记录重建讨论时要连还没补上的一起算，不然那一轮就不知道人说过什么。先取 `pending` 再读记录：反过来会漏掉当中补上的。 */
export function withUnrecorded(rows: any[], pending: readonly UserLine[]): any[] {
  const has = new Set(rows.flatMap((row) => row?.noteId ? [row.noteId] : []));
  return pending.filter((line) => !has.has(line.noteId)).reduce(placed, rows);
}

/** 库里还记着没补完的接着补（上一个进程留下的，或者写成了却没划掉的）；这个进程手上正补着的不插手。 */
export async function resumeHeardLines(): Promise<void> {
  const rows = await db.select({ id: tasks.id, lines: tasks.duetHeardLines }).from(tasks).where(isNotNull(tasks.duetHeardLines));
  for (const row of rows) for (const line of linesOf(row.lines)) if (!held.get(row.id)?.has(line.noteId)) await settle(row.id, line, 1);
}
