// 顾问的选项里说了「另开任务」的，选下它的那一笔就把那条任务挂到回复框顶上（dispatch-suggestion.ts 那一列）：用户可以
// 换人、改说明，按「派出去」就开工。任务正文是顾问交卷时一起写好的（`AdviceChoice.dispatch`），不用再叫醒执行者去写 ——
// 选的多半是到此为止，本来就没有哪一轮会替他挂。
//
// 跟决定同一笔落库：定了就一定挂着，那句话还没送出去就撤回的，挂着的跟着拿掉。是哪一次顾问挂的认批次（`batch`，一批
// 就它一件）；id 每挂一次换一个新的：页面按 id 记着「叉掉了」「改过标题和说明」，撤回重选挂上的是另一件，不能沿用。
import { and, eq, gte } from "drizzle-orm";
import type { AdviceChoice } from "@navi/shared/review-advice";
import { hangingSuggestions, type StoredSuggestion } from "@navi/shared/dispatch-suggestion";
import { reviewAdvices, tasks } from "../db/schema.js";
import { readSuggestions, serializedSuggestions } from "../dispatch-suggestion.js";
import { freeReviewReportPath } from "../free-review-files.js";
import type { ConclusionTransaction } from "../regression-conclusion-commit.js";
import { id, now } from "../util.js";

type AdviceRow = typeof reviewAdvices.$inferSelect;
type TaskRow = typeof tasks.$inferSelect;

const carvedBatch = (row: Pick<AdviceRow, "id">): string => `advice-${row.id}`;

const write = (transaction: ConclusionTransaction, taskId: string, items: readonly StoredSuggestion[]) =>
  transaction.update(tasks).set({ dispatchSuggestions: serializedSuggestions(items), dispatchPlan: null, updatedAt: now() }).where(eq(tasks.id, taskId));

/** 接手的看不到这条任务的对话：正文是顾问写的，从哪来、报告在哪由这里补上。 */
function bodyOf(row: AdviceRow, task: TaskRow, body: string): string {
  return `${body.trimEnd()}\n\n---\n从任务「${task.title}」（${task.id}）里转出来的：顾问看过之后，用户定了单独做。只做上面这件，原任务不用动。`
    + (row.runId && row.round !== null ? `\n相关的审查报告：${freeReviewReportPath(row.taskId, row.runId, row.round)}` : "");
}

/** 选过、派出去了，又撤回重选同一项的：那条任务已经在做，不再挂一遍。 */
const alreadyBuilt = async (transaction: ConclusionTransaction, row: AdviceRow, title: string): Promise<boolean> =>
  (await transaction.select({ id: tasks.id }).from(tasks).where(and(
    eq(tasks.dispatchedBy, row.taskId), eq(tasks.title, title), eq(tasks.archived, false), gte(tasks.createdAt, row.createdAt),
  )).limit(1)).length > 0;

/** 用户选了 `choice`：它带着任务的就挂上。已经有同名的挂着（执行者先挂过）就不挂第二件。 */
export async function hangCarvedTask(transaction: ConclusionTransaction, row: AdviceRow, choice: AdviceChoice | undefined): Promise<void> {
  if (!choice?.dispatch) return;
  const { title, body, base } = choice.dispatch;
  const task = (await transaction.select().from(tasks).where(eq(tasks.id, row.taskId))).at(0);
  if (!task) return;
  const items = readSuggestions(task);
  if (hangingSuggestions(items).some((item) => item.title === title) || await alreadyBuilt(transaction, row, title)) return;
  await write(transaction, task.id, [...items, {
    id: id(), title, body: bodyOf(row, task, body), note: "", target: null, base, proposedAt: now(),
    batch: carvedBatch(row), order: "parallel", wait: "none", review: "default",
  }]);
}

/** 决定撤回了：还挂着的那一件拿掉。已经派出去、点叉了的不在这一列里，不动。 */
export async function dropCarvedTask(transaction: ConclusionTransaction, row: Pick<AdviceRow, "id" | "taskId">): Promise<void> {
  const task = (await transaction.select().from(tasks).where(eq(tasks.id, row.taskId))).at(0);
  if (!task) return;
  const items = readSuggestions(task);
  const kept = items.filter((item) => item.batch !== carvedBatch(row));
  if (kept.length !== items.length) await write(transaction, task.id, kept);
}
