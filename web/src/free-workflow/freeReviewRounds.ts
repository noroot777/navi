// 自由审查各轮的叫法：右侧「审议」「工作流」两格和它们点开的正文共用这一份，免得同一轮
// 在两处各说各的。
import { reasoningEffortLabel } from "@navi/shared/cli-presets";
import type { FreeReviewRound, FreeReviewRun } from "@navi/shared";
import { deferOnly } from "@navi/shared/review-rounds";

// 结论和「没给出结论」怎么说，本体在 shared/src/review-rounds.ts（手机读的也是那一份），原样转出。
export { deferOnly, missingReportText, noVerdictCauseText, noVerdictSaidText, noVerdictText, reviewRoundLabel } from "@navi/shared/review-rounds";

const TIME_FORMAT = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
});
const CLOCK_FORMAT = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });

export function timeText(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : TIME_FORMAT.format(date);
}

export function durationText(startedAt: string, endedAt: string | null): string | null {
  if (!endedAt) return null;
  const ms = Date.parse(endedAt) - Date.parse(startedAt);
  if (!Number.isFinite(ms) || ms < 0) return null;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  return `${hours} 小时 ${minutes % 60} 分钟`;
}

/** 「8/9 14:22 · 9 分钟」：开始时间加用时，还没结束就只有开始时间。 */
export function timing(startedAt: string, endedAt: string | null): string {
  const duration = durationText(startedAt, endedAt);
  return `${timeText(startedAt)}${duration ? ` · ${duration}` : ""}`;
}

/** 「8/9 14:22 → 14:35」：点开一轮时那一行的起止。 */
export function timeRange(startedAt: string, endedAt: string | null): string {
  if (!endedAt) return `${timeText(startedAt)} 开始`;
  const end = new Date(endedAt);
  return `${timeText(startedAt)} → ${Number.isNaN(end.getTime()) ? endedAt : CLOCK_FORMAT.format(end)}`;
}

export function checkModeText(run: FreeReviewRun): string {
  return run.checkMode === "logic" ? "逻辑检查" : "语法检查";
}

/**
 * 这一轮是哪个模型审的：认审查回合拉起时记下的（`ranOn`）；老记录没记过就只剩 run 上的覆盖值。
 * null = 说不出名字（跟随 CLI 默认，或老记录跟随执行器）。
 */
export function reviewModelText(run: FreeReviewRun, round: FreeReviewRound): string | null {
  return round.ranOn ? round.ranOn.model : run.model;
}

export function reviewEffortText(run: FreeReviewRun, round: FreeReviewRound): string | null {
  const effort = round.ranOn ? round.ranOn.reasoningEffort : run.reasoningEffort;
  return effort ? reasoningEffortLabel(effort) : null;
}

export function reviewKey(runId: string, round: number): string {
  return `${runId}:${round}`;
}

export function reviewRoundTone(round: FreeReviewRound): "plain" | "bad" | "live" {
  if (round.status === "reviewing") return "live";
  return round.conclusion === "verified" ? "plain" : "bad";
}

// 同一类问题连着几轮没收口、这一轮的修复已经换成「改全或交给你选」（服务端熔断，见
// server/src/review-recurrence.ts）。措辞与时间线那一条同源，刷新后照样在。
export function recurrenceText(round: FreeReviewRound): string | null {
  return round.recurrence ? `同类问题第 ${round.recurrence} 轮未收口，已熔断` : null;
}

/** 这一轮的驳回是哪一种：谁不认什么（审查格那一轮下面「驳回」那一段的头）。 */
export function disputeWho(round: FreeReviewRound): string {
  if (deferOnly(round)) return "执行者说这几条该另开任务改";
  return round.dispute?.deferReason ? "执行者不认其中几条，另几条说该另开任务改" : "执行者不认这一轮意见";
}

