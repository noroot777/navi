// 修复交接里顾问那一段（free-review-prompts.ts 的两份修复交接都来这里取）。这一轮没问过、没问出结果，交回空串：
// 交接与没有顾问时逐字节相同。
import { repairAdviceSection, userDecisionsSection } from "./prompts.js";
import { advicesOf } from "./store.js";

export async function adviceNoteFor(taskId: string, runId: string, round: number): Promise<string> {
  const row = (await advicesOf(taskId)).filter((item) => item.runId === runId && item.round === round
    && item.status === "decided" && item.submission && !item.overturnedAt).at(-1);
  if (!row) return "";
  return repairAdviceSection(row);
}

/** 用户对顾问摆的那几道题定过什么，交给审查者（review-request-context.ts）。看驳回的归 free-review-settled.ts；没有就是空串。 */
export async function userDecisionsFor(taskId: string): Promise<string> {
  return userDecisionsSection((await advicesOf(taskId)).filter((row) =>
    row.trigger !== "dispute" && row.status === "decided" && row.decidedBy === "user" && row.question));
}
