// 讨论记录（transcript.jsonl）的**重建**：停下、失败、重启之后，从这份记录认出「谈到哪了」，好从那儿接着谈。
//
// 三件光看正文认不出来的事，都在这里定口径：
//   · 哪几行是**这一场**的。重新开一场不清记录（上一场留着给人看），轮次又从 1 数起；不分开的话，上一场的
//     第 5 轮、共同方案、人说过的话会被当成这一场的。所以每开一场记一行开始，收口（完成 / 取消）记一行结束。
//   · 哪一轮**说完了**。说到一半被停的那一行照样有正文，得看它是怎么收场的（turn.ts 落的 `exit` / `cut` / `error`）。
//   · 停在哪一步：开场、逐轮反驳、人说了一句之后的回炉、还是已经在收尾。
// 加这几样之前的老记录：没有开始行就整份算一场；没有 `exit` 的发言认不出说没说完，见 `finished` 与 `resumePoint`。
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RUNS_DIR } from "../paths.js";
import { now } from "../util.js";

export const RUN_MARK = "duet.run";

export type Voice = "A" | "B";
export interface DuetRow {
  type?: string;
  phase?: "start" | "end";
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
  at?: string;
}
export interface DuetRecord {
  /** 这一场的每一行，按先后。 */
  rows: DuetRow[];
  /** 这一场什么时候开始的；老记录没有。比它早的会话是上一场的。 */
  since: string | null;
  /** 这一场已经收口：再起就是新的一场，没有「停下处」可接。 */
  ended: boolean;
  /** 老记录没有收口行：最后一件事是关门或合稿的，多半是走到了头。人说的话还欠着时不作数（门是为那句话关的）。 */
  seemsEnded: boolean;
}

const fileOf = (taskId: string) => join(RUNS_DIR, taskId, "transcript.jsonl");

/** 尽力写：写不成只是退回「整份算一场」，不该让讨论起不来、收不了口。 */
export function markRun(taskId: string, phase: "start" | "end"): void {
  try {
    mkdirSync(join(RUNS_DIR, taskId), { recursive: true });
    appendFileSync(fileOf(taskId), JSON.stringify({ type: RUN_MARK, phase, at: now() }) + "\n");
  } catch (error) {
    console.warn(`[navi] 讨论 ${taskId} 的${phase === "start" ? "开始" : "收口"}没记进讨论记录:`, error);
  }
}

/**
 * 没有这份文件 = 还没谈过；别的读错往外抛（这一轮记失败、报出原因），不当成「没谈过」从第一轮失忆地重来。
 * 坏的那一行（追加写到一半被杀）跳过，跟 gate-version.ts 读开门行一个口径，不连累整份。
 */
function readLines(taskId: string): { line: string; row: DuetRow | null }[] {
  let raw: string;
  try {
    raw = readFileSync(fileOf(taskId), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return raw.split("\n").filter(Boolean).map((line) => {
    try {
      const row = JSON.parse(line) as DuetRow | null;
      return { line, row: row && typeof row === "object" ? row : null };
    } catch { return { line, row: null }; }
  });
}

const isRun = (row: DuetRow | null, phase: "start" | "end") => row?.type === RUN_MARK && row.phase === phase;
const isGate = (row: DuetRow) => row.type === "duet.gate" || row.type === "debate.gate";
const spoke = (row: DuetRow, speaker: string) => !row.type && row.speaker === speaker;
const isVoice = (row: DuetRow) => spoke(row, "A") || spoke(row, "B");
const roundOf = (row: DuetRow) => typeof row.round === "number" ? row.round : 0;

export function readRecord(taskId: string): DuetRecord {
  const all = readLines(taskId).flatMap(({ row }) => row ? [row] : []);
  const from = all.findLastIndex((row) => isRun(row, "start"));
  const rows = all.slice(from + 1);
  // 收口之后人又说了一句，讨论就从那儿接着谈下去了：末尾不再是收口那一行，它仍是同一场。
  const last = rows.at(-1);
  return {
    rows, since: from < 0 ? null : all[from]!.at ?? null, ended: isRun(last ?? null, "end"),
    seemsEnded: from < 0 && !!last && (isGate(last) ? last.open === false : spoke(last, "synthesis") && last.exit === undefined),
  };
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
 * 停在哪、还差什么。`rows` 已经撤掉没说完的那几行，`round` 是撤之前谈到的轮次（那一轮可能一行都不剩）。
 *   unopened  还没开过场的（盲态开场是双方各说各的，差谁补谁）；
 *   note      这一轮是人说了一句之后的回炉，重来要重放人的原话，不能退回普通反驳；
 *   missing   这一轮还差谁；
 *   closing   已经走过逐轮反驳、到了收尾（合过稿、开过门、人插过话），不再回头多吵几轮。
 */
export function resumePoint(rows: DuetRow[], round: number) {
  const has = (speaker: Voice) => rows.some((row) => spoke(row, speaker) && finished(row) && roundOf(row) === round);
  const note = gateRoundOf(rows, round);
  const voices: Voice[] = ["A", "B"];
  return {
    unopened: voices.filter((speaker) => !lastSaid(rows, speaker)),
    note,
    missing: voices.filter((speaker) => (!note?.target || note.target === speaker) && !has(speaker)),
    closing: rows.some((row) => isGate(row) || spoke(row, "synthesis") || spoke(row, "user")),
  };
}

/**
 * 把这一场停在半截、要重来的那几行撤掉，只动最后谈到的那一轮；别的行（上一场的、更早失败过的）原样留着。
 * `guess` = 老记录认不出最后那轮发言说没说完时，当没说完重来（一直是「重试」的做法）；后面已经合稿或开门的不猜，
 * 那说明它说完了。先写旁边再换上去：写到一半被杀不丢整份记录。
 */
export function dropUnfinished(taskId: string, guess: boolean): void {
  const lines = readLines(taskId);
  const from = lines.findLastIndex(({ row }) => isRun(row, "start")) + 1;
  const mine = lines.slice(from).flatMap(({ row }) => row ? [row] : []);
  const round = lastRound(mine);
  const guessed = guess ? mine.findLastIndex(isVoice) : -1;
  const vague = guessed >= 0 && mine[guessed]!.exit === undefined
    && !mine.slice(guessed + 1).some((row) => isGate(row) || spoke(row, "synthesis")) ? mine[guessed] : null;
  const kept = lines.filter(({ row }, index) => {
    if (index < from || !row) return true;
    if (row === vague) return false;
    return !((isVoice(row) || spoke(row, "synthesis")) && roundOf(row) >= round && !finished(row));
  });
  if (kept.length === lines.length) return;
  const file = fileOf(taskId);
  writeFileSync(`${file}.next`, kept.map(({ line }) => `${line}\n`).join(""));
  renameSync(`${file}.next`, file);
}
