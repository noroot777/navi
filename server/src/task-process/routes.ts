// 手机要的执行过程，两层：先是每一回合有哪几行、摆在哪儿（`/process`，每几秒问一次，只给变了的那一截），
// 点开了再要那一行里的步骤（`/process/steps`，一次一页），再点开一步才给它的参数（`/process/step`）。
// 整份执行过程不出门，说法全在这边算好（outline.ts）。这里只取库里和内存里的事实，读文件和排版在另一条线程（thread.ts）。
import { eq } from "drizzle-orm";
import type { Context, Hono } from "hono";
import type { Session, TaskStatus } from "@navi/shared";
import { db } from "../db/index.js";
import { sessions, sessionTurns, tasks } from "../db/schema.js";
import { turnFactsOf } from "../session-turns.js";
import { sessionWaiting } from "../session-waiting.js";
import { readableRunPath, sessionTracePath, sessionTranscriptPath } from "../transcript.js";
import type { ProcessQuestion, ProcessScene } from "./answer.js";
import { sessionDrafting } from "./drafting.js";
import { askProcess } from "./thread.js";

async function sceneOf(taskId: string): Promise<ProcessScene | null> {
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
  return {
    taskId, status: task.status as TaskStatus,
    sessions: rows.map((row) => ({
      session: {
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
      } as Session,
      paths: {
        output: readableRunPath(sessionTranscriptPath(taskId, row.id)), trace: readableRunPath(sessionTracePath(taskId, row.id)), closed: !!row.endedAt,
      },
      drafting: sessionDrafting(row.id, row.turnStartedAt),
    })),
  };
}

export function mountTaskProcessRoutes(api: Hono): void {
  const reply = async (c: Context, question: ProcessQuestion, missing = "not found") => {
    const scene = await sceneOf(c.req.param("id")!);
    const json = scene && await askProcess(scene, question);
    return json ? c.body(json, 200, { "content-type": "application/json" }) : c.json({ error: missing }, 404);
  };
  const count = (value: string | undefined) => Math.max(0, Math.floor(Number(value)) || 0);
  const at = (c: Context) => ({ turn: c.req.query("turn") ?? "", line: c.req.query("line") ?? "" });

  api.get("/tasks/:id/process", (c) => reply(c, { ask: "outline", have: c.req.query("have") ?? "" }));

  // 不说从哪一步起，就是最后那一页。
  api.get("/tasks/:id/process/steps", (c) => {
    const from = c.req.query("from");
    return reply(c, { ask: "steps", ...at(c), from: from === undefined ? null : count(from), count: count(c.req.query("count")) || Infinity });
  });

  api.get("/tasks/:id/process/step", (c) => reply(c, { ask: "step", ...at(c), n: count(c.req.query("n")), id: c.req.query("id") ?? "" }, "这一步已经不在了"));
}
