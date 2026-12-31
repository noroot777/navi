// 手机问的那三样怎么答：读会话的两份文件、排一遍（outline.ts）、挑出它要的那一截。跑在工作线程里（worker.ts）。
import type { DraftingEvent, Session, TaskStatus } from "@navi/shared";
import { sessionFiles, sessionFilesStamp, type SessionPaths } from "./files.js";
import { digest, processOutline, processStep, processStepDetail, rowsRev, stepAt, type ProcessOutline } from "./outline.js";

/** 库里和内存里此刻的样子，线程自己看不到。 */
export type ProcessScene = {
  taskId: string;
  status: TaskStatus;
  sessions: { session: Session; paths: SessionPaths; drafting: DraftingEvent | null }[];
  /** 上一问不是这条线程答的：手上留着的可能比已经答出去的旧，歇着的那份不能接着用。 */
  moved?: boolean;
};
export type ProcessQuestion =
  | { ask: "outline"; have: string }
  | { ask: "steps"; turn: string; line: string; from: number | null; count: number }
  | { ask: "step"; turn: string; line: string; id: string };

/** 一次最多给几行步骤。 */
const PAGE = 100;
/** 手上留几条任务算好的结果：点开一行、翻一页都接着用它。 */
const HELD = 6;
/** 跑着的时候，歇够上一次用时的这么多倍再算下一次：几兆的一条也只占一个核的一小半。开跑、收口不歇。 */
const REST = 2;

type Made = { stamp: string; facts: string; texts: Record<string, string>; outline: ProcessOutline; until: number };
const made = new Map<string, Made>();

/** 没有就是 null。 */
export async function answer(scene: ProcessScene, question: ProcessQuestion): Promise<object | null> {
  const { outline, texts } = await madeOf(scene);
  if (question.ask === "outline") return { ...since(outline, question.have), waiting: outline.waiting(Date.now()), texts };
  if (question.ask === "step") {
    const event = stepAt(outline, question.turn, question.line, question.id);
    return event && processStepDetail(event);
  }
  const rows = outline.rows(question.turn, question.line);
  if (!rows) return null;
  const count = Math.min(question.count, PAGE), from = question.from ?? Math.max(0, rows.length - count);
  return {
    total: rows.length, rev: rowsRev(rows), from,
    rows: rows.slice(from, from + count).map((row) => "prose" in row ? row : { id: row.id, ...processStep(row.event) }),
  };
}

async function madeOf({ taskId, status, sessions, moved }: ProcessScene): Promise<Made> {
  const live = sessions.map(({ session }) => session);
  const now = Date.now();
  const facts = JSON.stringify([
    status, live.map((session) => [session.id, session.startedAt, session.turnStartedAt, session.endedAt, session.awaitingUpstream, session.turnOutcomes, session.turnEnds]),
  ]);
  const running = status === "running" && live.some((session) => !session.endedAt);
  const shapes = await Promise.all(sessions.map(({ paths }) => sessionFilesStamp(paths)));
  const stamp = JSON.stringify([facts, shapes, sessions.map(({ drafting }) => drafting)]);
  const held = made.get(taskId);
  if (held && (held.stamp === stamp || (!moved && running && held.facts === facts && now < held.until))) return held;
  const files = await Promise.all(sessions.map(({ paths }) => sessionFiles(paths)));
  const begun = performance.now();
  const drafting = new Map(sessions.map((one) => [one.session.id, one.drafting]));
  const outline = processOutline({
    // 坏掉的那条会话照样参与排版（别的会话要靠它定先后），只是没有步骤。
    persisted: live.flatMap((session, index) => files[index]!.output === null ? [] : [{ session, output: files[index]!.output!, trace: files[index]!.trace ?? [] }]),
    sessions: live, status,
    drafting: (id) => drafting.get(id) ?? null,
  });
  // 收了尾的会话手机不再重读，后来又被改过的凭这个知道。
  const texts = Object.fromEntries(live.flatMap((session, index) => session.endedAt ? [[session.id, digest(shapes[index])]] : []));
  made.delete(taskId);
  made.set(taskId, { stamp, facts, texts, outline, until: Date.now() + (performance.now() - begun) * REST });
  for (const old of [...made.keys()].slice(0, -HELD)) made.delete(old);
  return made.get(taskId)!;
}

/**
 * 手机手上已经有的那一截不再发。凭据是「头几个回合 + 再下一个回合的头几行」各自的指纹：对得上就只给后面的，
 * 只有回合对得上就从那一回合整个给起（收口那一下，摊着的几行收成了一行），都对不上就全给。
 * 还在跑的那一回合最后一行一直在变，不算进凭据。
 */
function since({ turns, settled: end }: ProcessOutline, have: string) {
  const [turnCount, lineCount, head, body] = have.split(".");
  const at = Number(turnCount), row = Number(lineCount);
  let keep = 0, from = 0;
  if (Number.isInteger(at) && at >= 0 && at <= turns.length && head === digest(turns.slice(0, at))) {
    keep = at;
    const next = turns[at];
    if (next && row > 0 && row <= next.lines.length && body === digest([next.id, next.lines.slice(0, row)])) from = row;
  }
  const last = turns[end];
  const stable = last ? last.lines.length - 1 : 0;
  return {
    cursor: [end, stable, digest(turns.slice(0, end)), digest([last?.id, last?.lines.slice(0, stable) ?? []])].join("."),
    keep, lines: from,
    turns: turns.slice(keep).map((turn, index) => index ? turn : { ...turn, lines: turn.lines.slice(from) }),
  };
}
