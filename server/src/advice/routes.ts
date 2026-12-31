// 顾问的接口。前两组给人用（请一次、选一个、推翻、跨任务看准不准），后两个是智能体在回合里调的（MCP）。
import { desc, inArray } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { actorOf } from "../auth/context.js";
import { visibleTaskIds } from "../auth/visibility.js";
import { db } from "../db/index.js";
import { reviewAdvices, tasks } from "../db/schema.js";
import { DisputeStaleError, disputeResolutionOf } from "../free-review-dispute.js";
import { freeWorkflowState } from "../free-workflow-state.js";
import { NAVI_HEADERS, requestHeader } from "../request-headers.js";
import { chooseAdvice, overturnAdvice, respondAdvice } from "./answer.js";
import { AdviceRejection } from "./input.js";
import { requestAdvice, submitAdvice } from "./run.js";
import { adviceViews } from "./store.js";

type Guards = {
  blockedByHandoff: (c: Context) => Promise<Response | null>;
  turnIdentityError: (c: Context, taskId: string, what: string) => Promise<string | null>;
};

const NOTE_CAP = 4_000;
const noteOf = (raw: unknown): string | null => (typeof raw === "string" ? raw.trim().slice(0, NOTE_CAP) || null : null);
const bodyOf = (c: Context) => c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));

function failed(c: Context, error: unknown) {
  return c.json({
    error: error instanceof Error ? error.message : String(error),
    ...(error instanceof AdviceRejection ? { problems: error.problems } : {}),
    ...(error instanceof DisputeStaleError ? { stale: true } : {}),
  }, error instanceof AdviceRejection ? 400 : 409);
}

export function mountAdviceRoutes(api: Hono, guards: Guards): void {
  /** 手动请顾问看方向。 */
  api.post("/tasks/:id/free-workflow/advice", async (c) => {
    const blocked = await guards.blockedByHandoff(c);
    if (blocked) return blocked;
    try {
      const taskId = c.req.param("id");
      const body = await bodyOf(c);
      const { adviceId } = await requestAdvice(taskId, body.note === undefined ? undefined : noteOf(body.note));
      return c.json({ adviceId, state: await freeWorkflowState(taskId) }, 202);
    } catch (error) { return failed(c, error); }
  });

  api.post("/tasks/:id/free-workflow/advice/submit", async (c) => {
    const taskId = c.req.param("id");
    const stale = await guards.turnIdentityError(c, taskId, "顾问交卷");
    if (stale) return c.json({ error: stale }, 409);
    try {
      return c.json({ submitted: true, ...await submitAdvice(taskId, await bodyOf(c), { turnToken: requestHeader(c, NAVI_HEADERS.turnToken) ?? null }) });
    } catch (error) { return failed(c, error); }
  });

  api.post("/tasks/:id/free-workflow/advice/respond", async (c) => {
    const taskId = c.req.param("id");
    const stale = await guards.turnIdentityError(c, taskId, "表态");
    if (stale) return c.json({ error: stale }, 409);
    try {
      return c.json({ recorded: true, ...await respondAdvice(taskId, await bodyOf(c), { turnToken: requestHeader(c, NAVI_HEADERS.turnToken) ?? null }) });
    } catch (error) { return failed(c, error); }
  });

  /** 从选择题里选一个：`{ choice: 从 1 起, note? }`；都不选、自己写：`{ note }`。 */
  api.post("/tasks/:id/free-workflow/advice/:adviceId/choose", async (c) => {
    const blocked = await guards.blockedByHandoff(c);
    if (blocked) return blocked;
    try {
      return await chooseAdvice(c, c.req.param("id"), c.req.param("adviceId"), await bodyOf(c));
    } catch (error) { return failed(c, error); }
  });

  /** 推翻顾问定的结论：看驳回的给 `resolution`，其余的给 `note`（照它改）。 */
  api.post("/tasks/:id/free-workflow/advice/:adviceId/overturn", async (c) => {
    const blocked = await guards.blockedByHandoff(c);
    if (blocked) return blocked;
    try {
      const taskId = c.req.param("id");
      const body = await bodyOf(c);
      await overturnAdvice(c, taskId, c.req.param("adviceId"), {
        note: noteOf(body.note), resolution: body.resolution == null ? null : disputeResolutionOf(body.resolution),
      });
      return c.json(await freeWorkflowState(taskId));
    } catch (error) { return failed(c, error); }
  });

  /** 最近的顾问记录，跨任务：结论、执行者表态、下一轮审查结果都在里面，用来看它准不准。 */
  api.get("/review-advices", async (c) => {
    const limit = Math.min(500, Math.max(1, Math.trunc(Number(c.req.query("limit"))) || 100));
    const asked = await db.selectDistinct({ taskId: reviewAdvices.taskId }).from(reviewAdvices);
    const visible = [...await visibleTaskIds(actorOf(c), asked.map((row) => row.taskId))];
    const shown = await db.select().from(reviewAdvices).where(inArray(reviewAdvices.taskId, visible))
      .orderBy(desc(reviewAdvices.createdAt)).limit(limit);
    const titles = new Map(shown.length ? (await db.select({ id: tasks.id, title: tasks.title }).from(tasks)
      .where(inArray(tasks.id, [...new Set(shown.map((row) => row.taskId))]))).map((task) => [task.id, task.title]) : []);
    return c.json({ advices: (await adviceViews(shown)).map((advice) => ({ ...advice, taskTitle: titles.get(advice.taskId) ?? null })) });
  });
}
