// 回合账（`session_turns` + 会话行上的计数 + 内存里的活动身份）读出来说了什么，给回合那几份测试当判据用。
//
// 产品里读这份账的有好几处（工作回顾、用量、重启接管…），各取一角；这里把账面**整个**读一遍：哪几段
// 时间在跑、哪几段缺记录。测试于是能问人话：「它做的这张图落没落在它跑的那几段里」「缺了一轮，账上
// 看得出来吗」——拿 `output/` 里文件的修改时间去对。
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { asc, eq } from "drizzle-orm";
import { db } from "../src/db/index.js";
import { sessions, sessionTurns } from "../src/db/schema.js";
import { activeTurnStarts, unconfirmedTurns } from "../src/session-turns.js";
import { isDiagnosticSession } from "../src/turn-failure.js";

type Span = { start: number; end: number; approx: boolean };
export type TurnLedger = {
  /** 落在它跑的那几段里的文件，路径相对工作目录。 */
  artifacts: { path: string }[];
  /** 账上看得出来的缺口，人话。 */
  incomplete: string[];
};

const SETTLE_MS = 2000;
const GRACE_MS = 10 * 60 * 1000;
const UNSETTLED_MS = 6 * 60 * 60 * 1000;
const SKEW_MS = 1000;

export async function readTurnLedger(taskId: string, root: string): Promise<TurnLedger> {
  const spans: Span[] = [];
  const incomplete = new Set<string>();
  const add = (start: number, end: number, approx: boolean) => spans.push({ start, end: Math.max(start, end), approx });
  const turns = await db.select().from(sessionTurns).where(eq(sessionTurns.taskId, taskId)).orderBy(asc(sessionTurns.startedAt));
  for (const row of await db.select().from(sessions).where(eq(sessions.taskId, taskId))) {
    if (isDiagnosticSession(row)) continue;
    const recorded = turns.filter((turn) => turn.sessionId === row.id);
    const active = activeTurnStarts(row.id);
    const start = Date.parse(row.startedAt!);
    const ended = Date.parse(row.endedAt ?? "");
    const lastTurn = Date.parse(row.turnStartedAt ?? "");
    const guessEnd = (from: number) => (Number.isFinite(ended) ? ended : from + UNSETTLED_MS) + GRACE_MS;
    const wholeLife = () => { if (!active.size) add(start, guessEnd(Number.isFinite(lastTurn) ? Math.max(start, lastTurn) : start), true); };

    if (active.size) add(Math.min(...[...active].map((at) => Date.parse(at))), Number.POSITIVE_INFINITY, false);
    if (!recorded.length) {
      wholeLife();
      incomplete.add("只记下了会话的起止、没有逐回合记录");
      continue;
    }
    // 按起点去重：重复行不能当成多跑了一轮，那会抵掉另一轮的真缺口。
    const starts = [...new Set(recorded.map((turn) => turn.startedAt))].map((at) => Date.parse(at)).sort((a, b) => a - b);
    for (const turn of recorded) {
      const from = Date.parse(turn.startedAt);
      if (turn.endedAt) add(from, Date.parse(turn.endedAt) + SETTLE_MS, false);
      else if (!active.has(turn.startedAt)) {
        add(from, starts.find((at) => at > from) ?? (Number.isFinite(ended) ? ended + SETTLE_MS : guessEnd(from)), true);
        incomplete.add("有运行开始了却没留下收尾时刻");
      }
    }
    if (row.turnsBaseApprox) incomplete.add("在逐回合记录升级之前就跑过，缺没缺无从得知");
    const migrated = row.turnsBaseApprox != null;
    if (!migrated) incomplete.add("还没完成逐回合记录的升级");
    const expected = migrated && row.turnsStarted != null ? (row.turnsBase ?? 0) + row.turnsStarted : 0;
    const missing = Math.max(0, expected - starts.length) + (row.turnsLost ?? 0) + unconfirmedTurns(row.id);
    if (missing) incomplete.add("有运行连开始都没在库里留下记录");
    if (missing || !migrated) wholeLife();
    if (starts[0]! - start > SKEW_MS) add(start, starts[0]!, true);
    if (!active.size && Number.isFinite(lastTurn) && lastTurn - starts.at(-1)! > SKEW_MS) {
      add(lastTurn, guessEnd(lastTurn), true);
      incomplete.add("最后一个回合没留下记录");
    }
  }

  const artifacts: { path: string }[] = [];
  let estimated = false;
  const output = join(root, "output");
  for (const name of existsSync(output) ? readdirSync(output, { recursive: true, encoding: "utf8" }).sort() : []) {
    const info = statSync(join(output, name));
    const hits = info.isFile() ? spans.filter((span) => info.mtimeMs >= span.start && info.mtimeMs <= span.end) : [];
    if (!hits.length) continue;
    artifacts.push({ path: `output/${name.replaceAll("\\", "/")}` });
    estimated ||= hits.every((span) => span.approx);
  }
  if (estimated) incomplete.add("有文件是按估出来的时间段认的");
  return { artifacts, incomplete: [...incomplete] };
}
