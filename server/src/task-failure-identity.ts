// 「要重跑的是哪一次失败」：调用方带着它看到的那次失败的身份（task-result-version.ts `failureVersionOf`）来，
// 占住回合之后按它现核 —— 占位之前读的那一行可能已经过时（别处刚重跑过、又失败了一次），凭旧的那次失败起跑，
// 起的就是调用方没看过的新失败。
//   · /retry：飞书失败卡的代次；不传 = 眼前这一次（网页、MCP 照旧）。
//   · /run：Bot 重派它自己派出去的失败任务时必须带（bot/gate.ts），凭的是回报里那一次失败；别的调用方不传照旧。
import type { Context } from "hono";
import { eq } from "drizzle-orm";
import { db } from "./db/index.js";
import { tasks } from "./db/schema.js";
import { releaseTurn } from "./runs.js";
import { failureVersionOf } from "./task-result-version.js";

type Turn = Parameters<typeof releaseTurn>[1];

export const STALE_FAILURE = "要重试的那次失败之后任务又跑过了：请看最新的状态再重试";

/** 请求正文里的 expectedFailure；没有、读不出 = undefined。 */
export function readExpectedFailure(c: Context): Promise<string | undefined> {
  return c.req.json<{ expectedFailure?: unknown }>()
    .then((body) => (typeof body?.expectedFailure === "string" ? body.expectedFailure : undefined), () => undefined);
}

/**
 * 占着回合核：还是不是那一次失败。不是 = 还掉回合、返回此刻的状态（调用方回 409）；是、或没给期望值 = null。
 * 占着锁读库：抛错就得在这里还，否则它一直占着、之后 /run 一律 409（异常本身冒成 500）。
 */
export async function staleHeldFailure(taskId: string, turn: Turn, expected: string | undefined): Promise<{ status: string | undefined } | null> {
  if (expected === undefined) return null;
  const held = await db.select().from(tasks).where(eq(tasks.id, taskId)).then((rows) => rows.at(0), (error) => {
    releaseTurn(taskId, turn);
    throw error;
  });
  if (held && held.status === "failed" && failureVersionOf(held) === expected) return null;
  releaseTurn(taskId, turn);
  return { status: held?.status };
}
