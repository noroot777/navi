// 交给任务解的那份冲突，那一轮结束之后怎么算（账在 conflict-ledger.ts）。
//
// 只在它**停下来**时判：完成 / 失败 / 取消，没有悬着的提问和检查点，也没有回合占着。停在提问上的不判 —— 它按
// 交代先收了合并、等人拍板，答完接着解。被哨兵隔开的暂停同样不判。
//
// 解没解掉看代码，不看它怎么说：
//   · 前置那一种：分支有了新提交、工作区干净，而且它和另外几方交出来的那一版**合在一起**合得来（跟下游开工
//     同一份判据，merge-together.ts；分别都合得来不算）；
//   · 目标分支那一种：交接时那一版目标分支进来了，或者合得来了。目标分支之后又动、又撞上的是新的一次冲突，
//     由 merge-conflict-watch.ts 重新标出来，不算这一轮没解掉。
//
// 前置解完之后代码变过，原来的审查对不上了：照它上次审查的配置重新开一轮，审过才放下游
// （prerequisite-standing.ts 的「审过的就是现在的代码」那一条管着）。交接时没审过的，解完即可。
//
// 被用户停掉的当场记成没解掉（`haltConflictHandoff`），不看它停下时提交了什么，也不替他接着开审。
import { and, desc, eq } from "drizzle-orm";
import type { AgentType, FreeReviewCheckMode } from "@navi/shared";
import { isAcceptedStage, type TaskStage } from "@navi/shared";
import { bus } from "./bus.js";
import { db } from "./db/index.js";
import { freeReviewRuns, reviewerProfiles, tasks } from "./db/schema.js";
import {
  activeConflictHandoff, moveConflictHandoff, partyLabel, type ConflictHandoffRow, type ConflictParty,
} from "./conflict-ledger.js";
import { worktreePathFor } from "./git.js";
import { mergeOutcome, taskBranchHead, taskRepo, type TaskRepo } from "./merge-conflict-check.js";
import { mergeTogether } from "./merge-together.js";
import { isTurnClaimed } from "./runs.js";
import { commitAt, containsCommit } from "./task-branch-plan.js";
import { taskHoldOf } from "./task-hold.js";
import { republishTaskView } from "./task-republish.js";
import { alertLine, appendTaskTimeline } from "./task-timeline.js";
import { workspaceSnapshot } from "./workspace-fingerprint.js";

type TaskRow = typeof tasks.$inferSelect;

const MAX_ATTEMPTS = 3;
/** 没办成的那一步隔多久再试：状态事件会一连来好几个，别在一秒里把几次机会用完。 */
const RETRY_AFTER_MS = 20_000;
export const STOPPED_NOTE = "被你停下了";

/** 这份账动了：它自己那一格重发，等着它的下游重判（不管哪一种交接，它在解的时候都不能再接别的）。 */
export async function conflictHandoffChanged(row: ConflictHandoffRow): Promise<void> {
  (await import("./prerequisite-launch.js")).notePrerequisiteProgress(row.taskId);
  await republishTaskView([row.taskId]);
  if (row.kind === "target") bus.publish({ type: "task.acceptGate", taskId: row.taskId });
}

function atRest(task: TaskRow): boolean {
  return (task.status === "done" || task.status === "failed" || task.status === "canceled")
    && !task.question && !task.resumePrompt && !isTurnClaimed(task.id);
}

type Verdict = { kind: "resolved" } | { kind: "unresolved"; note: string | null } | { kind: "unknown"; error: string };

/** 它此刻这一版（`head`）和另外几方的 `others` 那几版放在一起，冲突还在不在。 */
export async function takenIn(kind: ConflictHandoffRow["kind"], others: ConflictParty[], repo: string, head: string): Promise<Verdict> {
  if (kind === "prerequisite") {
    const commits = [...others.filter((party) => !party.after).map((party) => party.commit), head,
      ...others.filter((party) => party.after).map((party) => party.commit)];
    const together = await mergeTogether(repo, commits);
    if (together.kind === "error") return { kind: "unknown", error: together.why };
    return together.kind === "clean" ? { kind: "resolved" } : { kind: "unresolved", note: null };
  }
  const [target] = others; // 目标分支那一种只有一方
  if (!target || await containsCommit(repo, target.commit, head)) return { kind: "resolved" };
  const outcome = await mergeOutcome(repo, target.commit, head);
  if (outcome.state === "unknown") return { kind: "unknown", error: outcome.error };
  return outcome.state === "clean" ? { kind: "resolved" } : { kind: "unresolved", note: null };
}

async function judge(row: ConflictHandoffRow, { task, repo }: TaskRepo): Promise<Verdict> {
  const head = await taskBranchHead(repo, task.id);
  if (!head) return { kind: "unresolved", note: "它的任务分支找不到了" };
  if (row.kind === "target") return takenIn(row.kind, row.others, repo, head);
  if (head === row.sourceCommit) return { kind: "unresolved", note: null };
  const snapshot = await workspaceSnapshot(worktreePathFor(repo, task.id), { verify: true });
  if (snapshot.dirty !== false) return { kind: "unresolved", note: "它的工作区里还有没提交的改动" };
  return takenIn(row.kind, row.others, repo, head);
}

// 放锁、状态、审查几路信号会一起来：同一个任务排成一条，后一路看到的是前一路落完的账。
const chains = new Map<string, Promise<void>>();
export function settleConflictHandoff(taskId: string): Promise<void> {
  const next = (chains.get(taskId) ?? Promise.resolve()).then(() => settle(taskId))
    .catch((error) => console.error(`[navi] 冲突交接结算失败 task=${taskId}（每分钟再看一次）:`, error));
  chains.set(taskId, next);
  void next.finally(() => { if (chains.get(taskId) === next) chains.delete(taskId); });
  return next;
}

async function settle(taskId: string): Promise<void> {
  const row = await activeConflictHandoff(taskId);
  if (!row || (row.phase !== "delivered" && row.phase !== "review_due")) return;
  const found = await taskRepo(taskId);
  if (!found) return;
  if (isAcceptedStage(found.task.stage as TaskStage | null) || found.task.archived) {
    return finish(row, "resolved", null);
  }
  if (!atRest(found.task)) return;
  if (row.attempts && Date.now() - Date.parse(row.updatedAt) < RETRY_AFTER_MS) return;
  if (row.phase === "review_due") return reopenReview(row, found.task);

  const verdict = await judge(row, found);
  if (verdict.kind === "unknown") {
    if (row.attempts + 1 >= MAX_ATTEMPTS) return finish(row, "ended", `没能确认解没解掉（${verdict.error}）`);
    await moveConflictHandoff(row.id, ["delivered"], { attempts: row.attempts + 1 });
    return;
  }
  if (verdict.kind === "unresolved") {
    // 目标分支那一种把「没解掉」钉在此刻的两个提交上：界面据此认得出是同一份冲突，任一边再动就重新算。
    const now = row.kind === "target" ? await standingAt(row, found) : {};
    return finish(row, "ended", verdict.note ?? row.note, now);
  }
  if (row.kind === "prerequisite" && row.reviewRunId) {
    const due = await moveConflictHandoff(row.id, ["delivered"], { phase: "review_due", attempts: 0, note: null });
    if (due) await reopenReview(due, found.task);
    return;
  }
  await finish(row, "resolved", null);
}

async function standingAt(row: ConflictHandoffRow, { repo }: TaskRepo): Promise<Partial<Pick<ConflictHandoffRow, "sourceCommit" | "others">>> {
  const [party] = row.others;
  const target = party?.branch ? await commitAt(repo, party.branch) : null;
  return { sourceCommit: await taskBranchHead(repo, row.taskId), ...(party && target ? { others: [{ ...party, commit: target }] } : {}) };
}

async function finish(row: ConflictHandoffRow, phase: "resolved" | "ended", note: string | null,
  at: Partial<Pick<ConflictHandoffRow, "sourceCommit" | "others">> = {}): Promise<void> {
  const moved = await moveConflictHandoff(row.id, ["delivered", "review_due"], { ...at, phase, note });
  if (!moved) return;
  if (row.kind === "prerequisite" && phase === "ended") {
    await appendTaskTimeline(row.taskId, alertLine(`和${row.others.map(partyLabel).join("、")}的冲突还没解掉${note ? `（${note}）` : ""}，等着开工的任务先停着。`));
  }
  // 先把预演按现在的提交算好再重发：不然「没解掉 / 解掉了」会先配上一份旧的冲突闪一下。
  if (row.kind === "target") await (await import("./merge-conflict-watch.js")).refreshMergeCheck(row.taskId);
  await conflictHandoffChanged(moved);
}

/**
 * 照上次审查的配置（审查者、检查方式、复审轮数、附言、执行器）再审一轮。期间已经有人重新派过审的不重复开；
 * 所在分组停着的先不开，放开之后每分钟那一扫接上。连着开不起来就交给用户 —— 代码变过没审，下游照样不会起。
 */
async function reopenReview(row: ConflictHandoffRow, task: TaskRow): Promise<void> {
  const latest = (await db.select().from(freeReviewRuns)
    .where(and(eq(freeReviewRuns.taskId, task.id), eq(freeReviewRuns.targetKind, "workspace")))
    .orderBy(desc(freeReviewRuns.createdAt)).limit(1)).at(0);
  if (!latest || latest.id !== row.reviewRunId) return finish(row, "resolved", null);
  if (await taskHoldOf(task)) return;
  try {
    if (!latest.reviewerId) throw new Error("上次的审查者已经不在了");
    const profile = (await db.select().from(reviewerProfiles).where(eq(reviewerProfiles.id, latest.reviewerId))).at(0);
    const same = profile && profile.agentType === latest.agentType && profile.executorId === latest.executorId
      && profile.model === latest.model && profile.reasoningEffort === latest.reasoningEffort;
    const { reservedOverride } = await import("./free-review-input.js");
    const { override } = same ? { override: null } : await reservedOverride({ agentType: latest.agentType as AgentType,
      executorId: latest.executorId, model: latest.model, reasoningEffort: latest.reasoningEffort });
    const { startFreeReview } = await import("./free-workflow.js");
    await startFreeReview(task.id, { reviewerId: latest.reviewerId, checkMode: latest.checkMode as FreeReviewCheckMode,
      retryLimit: latest.retryLimit, note: latest.note, override }, { holdTurn: true });
  } catch (error) {
    // 开审占着回合的那一刻被别的路抢先开了一轮，也算开上了：下一次进来按「最近那一轮不是当时那一轮」了结。
    const why = error instanceof Error ? error.message : String(error);
    const attempts = row.attempts + 1;
    if (attempts < MAX_ATTEMPTS) { await moveConflictHandoff(row.id, ["review_due"], { attempts }); return; }
    await appendTaskTimeline(task.id, alertLine(`冲突解完了，但没能自动重新审查（${why}）。请在「审议」里再派一次审查，审过之后等着它的任务会自动开工。`));
  }
  await finish(row, "resolved", null);
}

/** 用户按了停止：在办的那一份当场了结。返回有没有这样一份。 */
export async function haltConflictHandoff(taskId: string): Promise<boolean> {
  const row = await activeConflictHandoff(taskId);
  if (!row) return false;
  const stopped = await moveConflictHandoff(row.id, ["queued", "delivering", "delivered", "review_due"], { phase: "ended", note: STOPPED_NOTE });
  if (stopped) await conflictHandoffChanged(stopped);
  return !!stopped;
}
