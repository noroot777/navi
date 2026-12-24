// 讨论记录（transcript.jsonl）的**重建**：停下、失败、重启之后，从这份记录认出「谈到哪了」，好从那儿接着谈。
//
// 三件光看正文认不出来的事，都在这里定口径：
//   · 哪几行是**这一场**的。重新开一场不清记录（上一场留着给人看），轮次又从 1 数起；不分开的话，上一场的
//     第 5 轮、共同方案、人说过的话会被当成这一场的。边界记在库里（tasks.duet_run）：这一场从文件的第几个字节起、
//     收口了没有，跟「在跑」「完成 / 取消」那一笔状态同一个事务落 —— 落不下就起不来、收不了，不会出现状态换了、边界
//     没换。不记在文件里：那边写不进去的时候，状态照样往前走，下一次就把两场当成一场。
//   · 哪一轮**说完了**。说到一半被停的那一行照样有正文，得看它是怎么收场的（turn.ts 落的 `exit` / `cut` / `error`）。
//   · 停在哪一步：开场、逐轮反驳、人说了一句之后的回炉、还是已经在收尾。
// 加这几样之前的老讨论：没有边界，整份算一场；没有 `exit` 的发言认不出说没说完，见 `finished` 与 `resumePoint`。
import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { tasks } from "../db/schema.js";
import { RUNS_DIR } from "../paths.js";
import type { StatusTxWriter } from "../status.js";
import { now } from "../util.js";
import { inOrder } from "./said-order.js";

export type Voice = "A" | "B";
export interface DuetRow {
  type?: string;
  at?: string;
  open?: boolean;
  speaker?: string;
  round?: number;
  text?: string;
  target?: string;
  kind?: string;
  raised?: boolean;
  agrees?: boolean;
  conclusion?: string;
  error?: string;
  exit?: number;
  cut?: boolean;
  /** 这一轮说的是人在闸口上的那句（reDiscuss）。话没送到时没有 user 行，靠它跟普通反驳轮分开。 */
  forNote?: boolean;
}
/** `from` = 这一场从记录的第几个字节起；`since` = 什么时候开的，比它早的会话是上一场的。 */
export interface DuetRun { from: number; since: string | null; ended: boolean }
export interface DuetRecord {
  /** 这一场的每一行，按先后。 */
  rows: DuetRow[];
  /** 见 DuetRun；老讨论没有。 */
  since: string | null;
  /** 这一场已经收口：再起就是新的一场，没有「停下处」可接。 */
  ended: boolean;
  /** 老讨论没记过收口：最后一件事是关门或合稿的，多半是走到了头。人说的话还欠着时不作数（门是为那句话关的）。 */
  seemsEnded: boolean;
}

const fileOf = (taskId: string) => join(RUNS_DIR, taskId, "transcript.jsonl");

const isMissing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

/** 新开一场的边界：从此刻的文件末尾起。看不了文件（权限、IO 错）往外抛，这一场就不开。 */
export function freshRun(taskId: string): DuetRun {
  let from = 0;
  try { from = statSync(fileOf(taskId)).size; } catch (error) { if (!isMissing(error)) throw error; }
  return { from, since: now(), ended: false };
}

/** 库里记着的这一场；没有 = 老讨论（或从没开过）。 */
export async function currentRun(taskId: string): Promise<DuetRun | null> {
  const row = (await db.select({ run: tasks.duetRun }).from(tasks).where(eq(tasks.id, taskId))).at(0);
  return row?.run ? JSON.parse(row.run) as DuetRun : null;
}

/** 跟状态那一笔同一个事务写下边界（status.ts `alsoInTx`）。 */
export const storeRun = (taskId: string, run: DuetRun) => async (tx: StatusTxWriter): Promise<void> => {
  await tx.update(tasks).set({ duetRun: JSON.stringify(run) }).where(eq(tasks.id, taskId));
};

/**
 * 这一场之前的原样字节，和这一场的每一行。没有这份文件 = 还没谈过；别的读错往外抛（这一轮记失败、报出原因），不当成
 * 「没谈过」从第一轮失忆地重来。坏的那一行（追加写到一半被杀）跳过，跟 gate-version.ts 读开门行一个口径，不连累整份。
 */
function readRun(taskId: string, run: DuetRun | null): { head: Buffer; lines: { line: string; row: DuetRow | null }[] } {
  let raw: Buffer;
  try {
    raw = readFileSync(fileOf(taskId));
  } catch (error) {
    if (isMissing(error)) return { head: Buffer.alloc(0), lines: [] };
    throw error;
  }
  // 文件比边界还短 = 开场之后被删过、重新写起来的：里面的都是这一场的。
  const from = run && run.from <= raw.length ? run.from : 0;
  const lines = raw.subarray(from).toString("utf8").split("\n").filter(Boolean).map((line) => {
    try {
      const row = JSON.parse(line) as DuetRow | null;
      // 上一场收下、这一场开了才补写成的那句（heard-lines.ts）：落在这一段里，说的是上一场。
      const earlier = !!run?.since && row?.speaker === "user" && !!row.at && row.at < run.since;
      return { line, row: row && typeof row === "object" && !earlier ? row : null };
    } catch { return { line, row: null }; }
  });
  return { head: raw.subarray(0, from), lines };
}

const isGate = (row: DuetRow) => row.type === "duet.gate" || row.type === "debate.gate";
const spoke = (row: DuetRow, speaker: string) => !row.type && row.speaker === speaker;
const isVoice = (row: DuetRow) => spoke(row, "A") || spoke(row, "B");
const roundOf = (row: DuetRow) => typeof row.round === "number" ? row.round : 0;

export function readRecord(taskId: string, run: DuetRun | null): DuetRecord {
  const rows = inOrder(readRun(taskId, run).lines.flatMap(({ row }) => row ? [row] : []));
  const last = rows.at(-1);
  return {
    rows, since: run?.since ?? null, ended: !!run?.ended,
    seemsEnded: !run && !!last && (isGate(last) ? last.open === false : spoke(last, "synthesis") && last.exit === undefined),
  };
}

/** 有没有「停下处」可接：谈过、没收口。没有的话，再起就是新开一场。`owed` = 人说的话还欠着。 */
export function hasStopPoint(record: DuetRecord, owed: boolean): boolean {
  return !record.ended && (!record.seemsEnded || owed) && !!lastSpoken(record.rows);
}

/** 最后开过口的那一轮（说没说完都算），连退役的执行、审查轮。 */
export function lastSpoken(rows: DuetRow[]): DuetRow | undefined {
  return rows.findLast((row) => !row.type && ["A", "B", "impl", "review"].includes(row.speaker ?? ""));
}

/** 这一轮说完了：没报错、正常退出、不是被停在半截、说出了东西。没有 `exit` 的老记录按前后两样认。 */
export function finished(row: DuetRow): boolean {
  return !row.error && !row.cut && (row.exit ?? 0) === 0 && !!row.text?.trim();
}

/** 某一方最近一次说完的那一轮。 */
export function lastSaid(rows: DuetRow[], speaker: Voice): DuetRow | undefined {
  return rows.findLast((row) => spoke(row, speaker) && finished(row));
}

/** 谈到第几轮了：说过的（说没说完都算）和人插话开出来的轮次里最大的那个；一句没说过 = 1。 */
export function lastRound(rows: DuetRow[]): number {
  return Math.max(1, ...rows.filter((row) => isVoice(row) || spoke(row, "user")).map(roundOf));
}

/** 最近一次合成的共同方案对着第几轮；没合成过、合到一半被停 = null。 */
export function lastPlanRound(rows: DuetRow[]): number | null {
  const plan = rows.findLast((row) => spoke(row, "synthesis") && finished(row) && typeof row.round === "number");
  return plan ? plan.round! : null;
}

const targetOf = (row: DuetRow): Voice | undefined => row.target === "A" || row.target === "B" ? row.target : undefined;
const isNote = (row: DuetRow) => spoke(row, "user") && typeof row.text === "string" && !!row.text.trim();

/** 人最近一次在闸口上说的原文，喂给合稿。 */
export function lastUserNote(rows: DuetRow[]): { text: string; target?: Voice } | undefined {
  const note = rows.findLast(isNote);
  return note ? { text: note.text!, target: targetOf(note) } : undefined;
}

// 某一轮是否是 gate 介入轮:同 round 的最后一条 user 行。kind 旧行没存 —— 按
// 「有 target 即定向提问,否则按 inject」推断(inject 双方回炉,是更保守的一档)。
export function gateRoundOf(rows: DuetRow[], round: number): { kind: "inject" | "ask"; text: string; target?: Voice } | null {
  const note = rows.findLast((row) => isNote(row) && row.round === round);
  if (!note) return null;
  const target = targetOf(note);
  const kind = note.kind === "ask" || note.kind === "inject" ? note.kind : target ? "ask" : "inject";
  return { kind, text: note.text!, target };
}

/**
 * 停在哪、还差什么。`rows` 已经撤掉没说完的那几行，`before` 是撤之前的，`round` 是撤之前谈到的轮次（那一轮可能一行都不剩）。
 *   unopened  还没开过场的（盲态开场是双方各说各的，差谁补谁）；
 *   note      这一轮是人说了一句之后的回炉，重来要重放人的原话，不能退回普通反驳；
 *   missing   这一轮还差谁；
 *   rebutting 这一轮是普通的互相反驳，差的人要补上。不是的话，那几行是人的话没送到、白起的一轮，跟着那句话一起重来；
 *   closing   已经走过逐轮反驳、到了收尾（合过稿、开过门、人插过话），不再回头多吵几轮。
 */
export function resumePoint(rows: DuetRow[], round: number, before: DuetRow[]) {
  const has = (speaker: Voice) => rows.some((row) => spoke(row, speaker) && finished(row) && roundOf(row) === round);
  const note = gateRoundOf(rows, round);
  const voices: Voice[] = ["A", "B"];
  return {
    unopened: voices.filter((speaker) => !lastSaid(rows, speaker)),
    note,
    missing: voices.filter((speaker) => (!note?.target || note.target === speaker) && !has(speaker)),
    rebutting: !note && round > 1 && before.some((row) => isVoice(row) && roundOf(row) === round && !row.forNote),
    closing: rows.some((row) => isGate(row) || spoke(row, "synthesis") || spoke(row, "user")),
  };
}

/**
 * 这一场里算数的那几行：最后谈到的那一轮里停在半截、要重来的不算，更早失败过的留着。
 * `guess` = 老记录认不出最后那轮发言说没说完时，当没说完重来（一直是「重试」的做法）；后面已经合稿或开门的不猜，
 * 那说明它说完了。
 */
export function settledRows(rows: DuetRow[], guess: boolean): DuetRow[] {
  const round = lastRound(rows);
  const guessed = guess ? rows.findLastIndex(isVoice) : -1;
  const vague = guessed >= 0 && rows[guessed]!.exit === undefined
    && !rows.slice(guessed + 1).some((row) => isGate(row) || spoke(row, "synthesis")) ? rows[guessed] : null;
  return rows.filter((row) => row !== vague && !((isVoice(row) || spoke(row, "synthesis")) && roundOf(row) >= round && !finished(row)));
}

/** 把不算数的那几行从文件里撤掉，上一场的原样留着。先写旁边再换上去：写到一半被杀不丢整份记录。 */
export function dropUnfinished(taskId: string, run: DuetRun | null, guess: boolean): void {
  const { head, lines } = readRun(taskId, run);
  const settled = new Set(settledRows(lines.flatMap(({ row }) => row ? [row] : []), guess));
  const kept = lines.filter(({ row }) => !row || settled.has(row));
  if (kept.length === lines.length) return;
  const file = fileOf(taskId);
  writeFileSync(`${file}.next`, Buffer.concat([head, Buffer.from(kept.map(({ line }) => `${line}\n`).join(""))]));
  renameSync(`${file}.next`, file);
}
