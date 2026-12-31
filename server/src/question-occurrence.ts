import { createHash } from "node:crypto";
import type { tasks } from "./db/schema.js";

type TaskRow = typeof tasks.$inferSelect;

export function questionWaitMatches(owner: TaskRow, question = owner.waitOwnership?.question): boolean {
  return !!question && owner.question === question.text && owner.questionOptions === question.options && owner.questionItems === question.items;
}

/**
 * 「这一次提问」的身份：同样的题面再问一次也是另一次。提问占位（每次 ask 一个随机 id）对得上就用它；
 * 老数据没有占位，退回到「第几次提问 + 题面指纹」。飞书卡片和手机都记着看到的那一次，答复时带回来核
 * （task-question-record.ts），旧的答不中新的那一次。
 */
export function questionOccurrenceOf(owner: TaskRow): string {
  if (questionWaitMatches(owner)) return `q:${owner.waitOwnership!.question!.occupancy}`;
  const history = owner.questionHistory ? (JSON.parse(owner.questionHistory) as unknown[]).length : 0;
  const text = `${owner.question}\n${owner.questionOptions ?? ""}\n${owner.questionItems ?? ""}`;
  return `q:${history}:${createHash("sha256").update(text).digest("hex").slice(0, 12)}`;
}
