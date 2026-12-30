// 任务页上的历轮审查。审查记在两处：自由工作流的一场场派审（现在的任务都走这里），和更早那种一轮一轮的验证。
// 两处并成一列，旧的在前；合并之后对着成果再审的那几轮排在最后。
// iOS 那边是同一套规则（ios/Core/ReviewRound.swift），由 ios/scripts/samples.mjs 拿这份算出答案来对。
import type { FreeReviewRound, FreeReviewRun, FreeWorkflowState, TaskReviewInfo, TaskReviewRound } from "@navi/shared";
import { missingReportText, noVerdictSaidText, reviewRoundLabel } from "@navi/shared/review-rounds";

export interface ShownReviewRound {
  /** 轮号每场从 1 数起，单凭它认不出是哪一轮。 */
  key: string;
  /** 哪一场派审；null = 更早那种验证。截图照它去取。 */
  runId: string | null;
  round: number;
  title: string;
  reviewer: string | null;
  verdict: "running" | "passed" | "failed" | "none";
  label: string;
  report: string;
  /** 报告还没有时说的那一句。 */
  missing: string;
  /** 没给出结论时执行器自己说的那句。 */
  said: string | null;
  screenshots: string[];
  /** 过了保留期、已经删掉的截图有几张。 */
  expired: number;
}

// 就地验证没有独立任务行，服务端把这一格当成「这一轮跑完没有」来填，与历史的独立审查任务同一套判据。
const IN_FLIGHT = new Set(["backlog", "queued", "running", "paused"]);

function older(round: TaskReviewRound): ShownReviewRound {
  const verdict = round.conclusion === "verified" ? "passed" : round.conclusion === "verify_failed" ? "failed" : IN_FLIGHT.has(round.reviewTaskStatus) ? "running" : "none";
  return {
    key: `${round.round}-${round.where}`,
    runId: null,
    round: round.round,
    title: `第 ${round.round} 轮审查`,
    reviewer: null,
    verdict,
    label: { passed: "已通过", failed: "未通过", running: "审查中", none: "无结论" }[verdict],
    report: round.reportMarkdown,
    missing: verdict === "running" ? "还在审，报告写完会出现在这里。" : "这一轮没有留下报告。",
    said: null,
    screenshots: round.screenshots,
    expired: 0,
  };
}

function current(run: FreeReviewRun, round: FreeReviewRound): ShownReviewRound {
  const reviewing = round.status === "reviewing";
  return {
    key: `${run.id}:${round.round}`,
    runId: run.id,
    round: round.round,
    title: run.target?.kind === "accepted_merge" ? `合并结果审查 · ${run.target.mergeCommit.slice(0, 8)}` : `第 ${round.round} 轮审查`,
    reviewer: run.reviewerName || null,
    verdict: reviewing ? "running" : round.conclusion === "verified" ? "passed" : round.conclusion === "verify_failed" ? "failed" : "none",
    label: reviewRoundLabel(round),
    report: round.reportMarkdown,
    missing: missingReportText(round),
    said: reviewing ? null : noVerdictSaidText(round.noVerdict),
    screenshots: round.screenshots,
    expired: round.expiredScreenshots?.length ?? 0,
  };
}

/** `free` = 自由工作流那一份；不是自由工作流的任务没有，给 null。 */
export function shownReviewRounds(old: Pick<TaskReviewInfo, "rounds"> | undefined, free: Pick<FreeWorkflowState, "reviews"> | null | undefined): ShownReviewRound[] {
  const merged = (run: FreeReviewRun) => run.target?.kind === "accepted_merge";
  const runs = [...(free?.reviews ?? [])].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return [
    ...(old?.rounds ?? []).map(older),
    ...[...runs.filter((run) => !merged(run)), ...runs.filter(merged)].flatMap((run) => run.rounds.map((round) => current(run, round))),
  ];
}

/** 两处各读一遍的结果：读成的那几份，和没读成的那一处为什么。 */
export interface ReviewReads {
  old?: Pick<TaskReviewInfo, "rounds">;
  runs?: Pick<FreeWorkflowState, "reviews">;
  error: unknown;
}

export function reviewReads(old: PromiseSettledResult<ReviewReads["old"]>, runs: PromiseSettledResult<ReviewReads["runs"] | null>): ReviewReads {
  const failed = [old, runs].find((one) => one.status === "rejected");
  return {
    ...(old.status === "fulfilled" ? { old: old.value } : {}),
    ...(runs.status === "fulfilled" && runs.value ? { runs: runs.value } : {}),
    error: failed?.reason ?? null,
  };
}

/** 一张证据截图在接口里的位置（接在 `/api/tasks/<id>/` 后面）。 */
export function reviewFilePath(of: Pick<ShownReviewRound, "runId" | "round">, name: string): string {
  const query = `round=${of.round}&name=${encodeURIComponent(name)}`;
  return of.runId === null ? `review/file?${query}` : `free-workflow/review-file?run=${encodeURIComponent(of.runId)}&${query}`;
}
