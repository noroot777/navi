// 谁来当顾问（@navi/shared/review-advice 的 `ReviewAdvisorSetting`）。跟审查者配置同一套归属：个人面资源，
// 每人至多一位；一条任务用的是**它归属人**设的那位，不看此刻是谁在操作。没设 = 顾问这条支线整个不存在。
import type { AgentType } from "@navi/shared";
import type { ReviewAdvisorSetting } from "@navi/shared/review-advice";
import { AGENT_TYPES } from "@navi/shared";
import { eq } from "drizzle-orm";
import type { Hono } from "hono";
import { actorOf, ownerIdOf } from "../auth/context.js";
import { executorScope } from "../auth/owned-executors.js";
import { db } from "../db/index.js";
import { agents, reviewAdvisors, type tasks } from "../db/schema.js";
import { now } from "../util.js";

type AdvisorRow = typeof reviewAdvisors.$inferSelect;

const keyOf = (owner: string | null | undefined): string => owner ?? "";

/** 这条任务该请谁；没设是 null。 */
export async function advisorOf(task: Pick<typeof tasks.$inferSelect, "ownerUserId">): Promise<AdvisorRow | null> {
  return (await db.select().from(reviewAdvisors).where(eq(reviewAdvisors.owner, keyOf(task.ownerUserId)))).at(0) ?? null;
}

async function viewOf(row: AdvisorRow | null): Promise<ReviewAdvisorSetting | null> {
  if (!row) return null;
  const profile = row.executorId
    ? (await db.select({ name: agents.name, ownerUserId: agents.ownerUserId }).from(agents).where(eq(agents.id, row.executorId))).at(0)
    : null;
  return {
    agentType: row.agentType as AgentType,
    executorId: row.executorId,
    executorLabel: profile && keyOf(profile.ownerUserId) === row.owner ? profile.name : null,
    model: row.model,
    reasoningEffort: row.reasoningEffort,
    updatedAt: row.updatedAt,
  };
}

function text(value: unknown, field: string, max: number): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new Error(`${field} 必须是字符串或 null`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw new Error(`${field} 不能超过 ${max} 个字符`);
  return trimmed || null;
}

export function mountReviewAdvisorRoutes(api: Hono): void {
  api.get("/review-advisor", async (c) => c.json({ advisor: await viewOf(await advisorOf({ ownerUserId: ownerIdOf(actorOf(c)) })) }));

  // 整份覆盖：换了智能体，模型和智能水平就得跟着重选，只改一半会拼出谁都没选过的组合。
  api.put("/review-advisor", async (c) => {
    try {
      const body = await c.req.json<Record<string, unknown>>();
      if (typeof body.agentType !== "string" || !(AGENT_TYPES as readonly string[]).includes(body.agentType)) throw new Error("智能体类型无效");
      const executorId = text(body.executorId, "executorId", 100);
      if (executorId) {
        const actual = (await executorScope(actorOf(c))).typeOf(executorId);
        if (!actual) throw new Error("所选执行器不存在");
        if (actual !== body.agentType) throw new Error(`所选执行器属于 ${actual}，与 ${body.agentType} 不匹配`);
      }
      const row: AdvisorRow = {
        owner: keyOf(ownerIdOf(actorOf(c))), agentType: body.agentType, executorId,
        model: text(body.model, "model", 160), reasoningEffort: text(body.reasoningEffort, "reasoningEffort", 60), updatedAt: now(),
      };
      await db.insert(reviewAdvisors).values(row).onConflictDoUpdate({ target: reviewAdvisors.owner, set: row });
      return c.json({ advisor: await viewOf(row) });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  // 不请顾问了：在跑的那次照旧跑完（它的配置已经记在那一条记录上），之后不再问。
  api.delete("/review-advisor", async (c) => {
    await db.delete(reviewAdvisors).where(eq(reviewAdvisors.owner, keyOf(ownerIdOf(actorOf(c)))));
    return c.json({ advisor: null });
  });
}
