// 前置都站稳了、代码却合不到一起时，叫醒其中一条把冲突解掉（全自动）。解完、（审过的）重新审过，它重新站稳，
// 下游照原来的放行机制自己开工，不用用户点。
//
// 叫谁：只在「还没验收、自己有独立工作区、现在空闲、没被用户按住」的里面挑，都合适就叫排在后面的那条。和目标
// 分支冲突的叫那条前置，让它把目标分支合进来。一个都不合适就照旧停住、说清为什么；只是眼下正忙的等它停下来再判。
//
// 同一对只自动叫一次（conflict-ledger.ts `earlierPrerequisiteHandoff`）：叫醒了没解掉、解掉了又和同一方撞上、
// 没送到、被用户停下，都停下来交给用户，由「再解一次」（`again`）放行一次。几个下游等同一条前置时，先判到的那个
// 叫醒它，后判的看到它「正在解」就等着（prerequisite-standing.ts）。
//
// 由开工判定（prerequisite-gate.ts）在仓库锁里调用。这里不碰任何分支和工作区，只登记、投递；解冲突的那一轮也
// 只动它自己的分支。
import { and, desc, eq } from "drizzle-orm";
import { isAcceptedStage, type TaskStage } from "@navi/shared";
import { db } from "./db/index.js";
import { freeReviewRuns, type tasks } from "./db/schema.js";
import {
  activeConflictHandoff, earlierPrerequisiteHandoff, openConflictHandoff, partyLabel, targetPartyId,
  type ConflictHandoffRow, type ConflictParty,
} from "./conflict-ledger.js";
import { deliverConflictHandoff } from "./conflict-delivery.js";
import { prerequisiteConflictPrompt } from "./conflict-prompt.js";
import { conflictHandoffChanged } from "./conflict-settle.js";
import { activeDebateOf } from "./free-review-debate.js";
import { discussionHolds } from "./discussion.js";
import { adviceHolds } from "./advice/store.js";
import type { PrerequisiteConflict } from "./prerequisite-start-point.js";
import { IS_PREVIEW_INSTANCE } from "./preview-instance.js";
import { holdText, taskHoldOf } from "./task-hold.js";
import { isTaskBusy } from "./task-busy.js";
import { appendTaskTimeline, receiptLine } from "./task-timeline.js";

type TaskRow = typeof tasks.$inferSelect;

/**
 * `handed` = 叫醒了；`wait` = 能解的那条眼下正忙，等它停下来再判；`stuck` = 停住交给用户，`why` 接在「合不到一起」
 * 后面，`canRetry` = 解过一次没成，可以让它再解一次。
 */
export type ConflictHandling =
  | { kind: "handed"; reason: string }
  | { kind: "wait"; reason: string }
  | { kind: "stuck"; why: string | null; canRetry: boolean };

const label = (task: TaskRow) => `「${task.title || task.id}」`;

type Suitability = { ok: true } | { ok: false; why: string; busy?: true };

async function suitable(task: TaskRow): Promise<Suitability> {
  if (IS_PREVIEW_INSTANCE) return { ok: false, why: "预览里不叫醒任务" };
  if (isAcceptedStage(task.stage as TaskStage | null)) return { ok: false, why: `${label(task)}已经验收` };
  if (task.archived) return { ok: false, why: `${label(task)}已归档` };
  if (!task.useWorktree) return { ok: false, why: `${label(task)}不用独立工作区` };
  if (task.status !== "done") return { ok: false, why: `${label(task)}还没完成` };
  if (task.question) return { ok: false, why: `${label(task)}在等你答复` };
  if (task.resumePrompt) return { ok: false, why: `${label(task)}停在检查点上` };
  const hold = await taskHoldOf(task);
  if (hold) return { ok: false, why: `${label(task)}停着（${holdText(hold)}）` };
  if (isTaskBusy(task) || await activeConflictHandoff(task.id)) return { ok: false, busy: true, why: `${label(task)}正忙` };
  if (await activeDebateOf(task.id) || await discussionHolds(task.id)) return { ok: false, busy: true, why: `${label(task)}正在讨论` };
  if (await adviceHolds(task.id)) return { ok: false, busy: true, why: `${label(task)}正在请顾问看方向` };
  return { ok: true };
}

export async function handlePrerequisiteConflict(downstream: TaskRow, conflict: PrerequisiteConflict, again: boolean): Promise<ConflictHandling> {
  // 后面的排前面：都合适就叫后面那条。同一版代码可能有好几条任务都算数（一条建在另一条上、自己没改）。
  const candidates = [...conflict.parties].reverse().flatMap((party) => [...party.owners].reverse().map((task) => ({ party, task })));
  const refusals: Suitability[] = [];
  for (const { party, task } of candidates) {
    const judged = await suitable(task);
    if (!judged.ok) { refusals.push(judged); continue; }
    const position = conflict.parties.indexOf(party);
    const others = conflict.parties.flatMap((entry, index): ConflictParty[] => {
      if (entry === party) return [];
      const order = index > position ? { after: true as const } : {};
      if (entry.target) {
        const branch = conflict.targetBranch!;
        return [{ kind: "target", id: targetPartyId(branch), name: branch, branch, commit: entry.commit, ...order }];
      }
      const [owner] = entry.owners;
      return [{ kind: "task", id: owner!.id, name: label(owner!), commit: entry.commit, ...order }];
    });
    const earlier = again ? null : await earlierPrerequisiteHandoff(task.id, others.map((other) => other.id));
    if (earlier) return { kind: "stuck", canRetry: true, why: triedText(earlier, task) };
    return hand(downstream, { task, commit: party.commit }, others, conflict.files);
  }
  const busy = refusals.find((refusal) => !refusal.ok && refusal.busy);
  if (busy && !busy.ok) return { kind: "wait", reason: `${busy.why}，等它停下来再让它解冲突` };
  const why = [...new Set(refusals.flatMap((refusal) => refusal.ok ? [] : [refusal.why]))].join("，");
  return { kind: "stuck", canRetry: false, why: why ? `没有能自动去解的（${why}）` : null };
}

function triedText(earlier: ConflictHandoffRow, task: TaskRow): string {
  const who = earlier.taskId === task.id ? label(task) : "另一条";
  if (earlier.phase === "resolved") return `让${who}解过一次，之后又冲突了`;
  if (earlier.phase === "failed") return `没能叫醒${who}去解（${earlier.note ?? "原因不明"}）`;
  return `让${who}解过一次，没解掉${earlier.note ? `（${earlier.note}）` : ""}`;
}

async function hand(downstream: TaskRow, resolver: { task: TaskRow; commit: string }, others: ConflictParty[], files: string[]): Promise<ConflictHandling> {
  const { task, commit } = resolver;
  // 解完照这一轮审查的配置重新审；交接时没审过的，解完即站稳。
  const reviewed = (await db.select({ id: freeReviewRuns.id }).from(freeReviewRuns)
    .where(and(eq(freeReviewRuns.taskId, task.id), eq(freeReviewRuns.targetKind, "workspace")))
    .orderBy(desc(freeReviewRuns.createdAt)).limit(1)).at(0);
  const title = downstream.title || downstream.id;
  const opened = await openConflictHandoff({ taskId: task.id, kind: "prerequisite", sourceCommit: commit, others, files,
    reviewRunId: reviewed?.id ?? null, prompt: prerequisiteConflictPrompt({ downstream: title, others, files, review: !!reviewed }) });
  if (!opened) return { kind: "wait", reason: `${label(task)}正忙，等它停下来再让它解冲突` };
  const names = others.map(partyLabel).join("、");
  await appendTaskTimeline(task.id, receiptLine(`冲突交接：「${title}」等着开工，这条任务和${names}的改动合不到一起，已叫醒它在自己的分支上解。`));
  await conflictHandoffChanged(opened);
  deliverConflictHandoff(opened);
  return { kind: "handed", reason: `${label(task)}正在解和${names}的冲突` };
}
