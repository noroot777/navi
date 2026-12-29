// 修复交接里顾问那一段（free-review-prompts.ts 的两份修复交接都来这里取）。这一轮没问过、没问出结果，交回空串：
// 交接与没有顾问时逐字节相同。
import { now } from "../util.js";
import { repairAdviceSection } from "./prompts.js";
import { advicesOf, patchAdvice } from "./store.js";

export async function adviceNoteFor(taskId: string, runId: string, round: number): Promise<string> {
  const row = (await advicesOf(taskId)).filter((item) => item.runId === runId && item.round === round
    && item.status === "decided" && item.submission && !item.overturnedAt).at(-1);
  if (!row) return "";
  const text = repairAdviceSection(row);
  // 记下交出去的时刻：交到手上了，执行者才表得了态（answer.ts `respondAdvice`）。
  if (text && !row.handedAt) await patchAdvice(row, { handedAt: now() });
  return text;
}
