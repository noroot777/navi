// 手机要的执行过程，两层：先是每一回合有哪几行、摆在哪儿（`/process`，每几秒问一次，只给变了的那一截），
// 点开了再要那一行里的步骤（`/process/steps`，一次一页），再点开一步才给它的参数（`/process/step`）。
// 整份执行过程不出门，说法全在这边算好（outline.ts）。
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Context, Hono } from "hono";
import type { Session, TaskStatus } from "@navi/shared";
import { db } from "../db/index.js";
import { sessions, sessionTurns, tasks } from "../db/schema.js";
import { turnFactsOf } from "../session-turns.js";
import { sessionWaiting } from "../session-waiting.js";
import { sessionDrafting } from "./drafting.js";
import { sessionFiles, sessionFilesStamp } from "./files.js";
import { processOutline, processStep, processStepDetail, type ProcessOutline } from "./outline.js";

/** 一次最多给几行步骤。 */
const PAGE = 100;
/** 手上留几条任务算好的结果：点开一行、翻一页都接着用它。 */
const HELD = 6;
/** 算一次要占住服务一会儿（几兆的一条要几百毫秒），跑着的时候歇够它的这么多倍再算下一次，跟得再紧也只占一小份。开跑、收口不歇。 */
const REST = 10;

type Made = { stamp: string; facts: string; outline: ProcessOutline; until: number };
const made = new Map<string, Made>();
const making = new Map<string, Promise<ProcessOutline | null>>();

/** 一条任务此刻的执行过程；没有这条任务就是 null。几处同时问的挨个来：前一个算好的，后一个多半直接用上。 */
export function taskProcess(taskId: string): Promise<ProcessOutline | null> {
  const work = (making.get(taskId) ?? Promise.resolve(null)).catch(() => null).then(() => make(taskId))
    .finally(() => { if (making.get(taskId) === work) making.delete(taskId); });
  making.set(taskId, work);
  return work;
}

async function make(taskId: string): Promise<ProcessOutline | null> {
  // 会话行和回合行出自同一个读批，理由见 task-session-routes.ts 的 sessionsForTask。
  const [[task], rows, spans] = await db.batch([
    db.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, taskId)),
    db.select().from(sessions).where(eq(sessions.taskId, taskId)),
    db.select({
      sessionId: sessionTurns.sessionId, startedAt: sessionTurns.startedAt, endedAt: sessionTurns.endedAt,
      outcome: sessionTurns.outcome, interruption: sessionTurns.interruption,
    }).from(sessionTurns).where(eq(sessionTurns.taskId, taskId)),
  ]);
  if (!task) return null;
  const turns = turnFactsOf(spans);
  const live = rows.map((row): Session => ({
    ...row,
    role: row.role as Session["role"],
    agentType: row.agentType as Session["agentType"],
    transcriptPath: "",
    usage: null,
    context: null,
    awaitingUpstream: sessionWaiting(row.id, row.turnStartedAt).length > 0,
    turnOutcomes: turns.get(row.id)?.outcomes ?? {},
    turnInterruptions: turns.get(row.id)?.interruptions ?? {},
    turnEnds: turns.get(row.id)?.ends ?? {},
  } as Session));
  const status = task.status as TaskStatus;
  const now = Date.now();
  const drafting = new Map(live.map((session) => [session.id, sessionDrafting(session.id)]));
  const facts = JSON.stringify([
    status, live.map((session) => [session.id, session.startedAt, session.turnStartedAt, session.endedAt, session.awaitingUpstream, session.turnOutcomes, session.turnEnds]),
  ]);
  const running = status === "running" && live.some((session) => !session.endedAt);
  const stamp = JSON.stringify([
    facts, await Promise.all(rows.map((row) => sessionFilesStamp(taskId, row.id))), [...drafting.values()],
  ]);
  const held = made.get(taskId);
  if (held && (held.stamp === stamp || (running && held.facts === facts && now < held.until))) return held.outline;
  const files = await Promise.all(rows.map((row) => sessionFiles(taskId, row.id, !!row.endedAt)));
  const begun = performance.now();
  const outline = processOutline({
    // 坏掉的那条会话照样参与排版（别的会话要靠它定先后），只是没有步骤。
    persisted: live.flatMap((session, index) => files[index]!.output === null ? [] : [{ session, output: files[index]!.output!, trace: files[index]!.trace ?? [] }]),
    sessions: live, status,
    drafting: (id) => drafting.get(id) ?? null,
  });
  made.delete(taskId);
  made.set(taskId, { stamp, facts, outline, until: Date.now() + (performance.now() - begun) * REST });
  for (const old of [...made.keys()].slice(0, -HELD)) made.delete(old);
  return outline;
}

const digest = (value: unknown) => createHash("sha1").update(JSON.stringify(value)).digest("base64url").slice(0, 10);

/**
 * 手机手上已经有的那一截不再发。凭据是「头几个回合 + 再下一个回合的头几行」各自的指纹：对得上就只给后面的，
 * 只有回合对得上就从那一回合整个给起（收口那一下，摊着的几行收成了一行），都对不上就全给。
 * 还在跑的那一回合最后一行一直在变，不算进凭据。
 */
function since({ turns, settled: end }: ProcessOutline, have: string | undefined) {
  const [turnCount, lineCount, head, body] = (have ?? "").split(".");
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

export function mountTaskProcessRoutes(api: Hono): void {
  const rowsOf = async (c: Context) => (await taskProcess(c.req.param("id")!))?.rows(c.req.query("turn") ?? "", c.req.query("line") ?? "") ?? null;
  const count = (value: string | undefined) => Math.max(0, Math.floor(Number(value)) || 0);

  api.get("/tasks/:id/process", async (c) => {
    const outline = await taskProcess(c.req.param("id"));
    if (!outline) return c.json({ error: "not found" }, 404);
    return c.json({ ...since(outline, c.req.query("have")), waiting: outline.waiting(Date.now()) });
  });

  api.get("/tasks/:id/process/steps", async (c) => {
    const rows = await rowsOf(c);
    if (!rows) return c.json({ error: "not found" }, 404);
    const from = count(c.req.query("from"));
    return c.json({ total: rows.length, rows: rows.slice(from, from + PAGE).map((row) => "prose" in row ? row : processStep(row.event)) });
  });

  api.get("/tasks/:id/process/step", async (c) => {
    const row = (await rowsOf(c))?.[count(c.req.query("n"))];
    if (!row || "prose" in row) return c.json({ error: "not found" }, 404);
    return c.json(processStepDetail(row.event));
  });
}
