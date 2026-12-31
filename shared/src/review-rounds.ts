// 自由审查一轮的叫法：结论怎么说、没给出结论时说到什么程度。电脑上的审查格（web/src/free-workflow/freeReviewRounds.ts）
// 和手机上的任务页读同一份。
import type { FreeReviewRound } from "./free-workflow.ts";
import type { ReviewNoVerdict } from "./timeline-notice.ts";

// 「只提了转出、一条都没驳」要单独说：执行者那时说的恰恰是**报告是对的**，只是不该
// 在这个任务里修。一律写「已驳回」会让用户以为双方在争这条意见成不成立，从而把
// 「转为独立任务」当成「采纳执行者」的同义词按下去（卡片标题同判据）。
export function deferOnly(round: FreeReviewRound): boolean {
  return !!round.dispute?.deferReason && !round.dispute.reason;
}

// 驳回过的轮次不能只显示「未通过」：那一轮到底是照改了、还是被用户判作废了，是两件
// 完全不同的事，列表和正文都得带着说。
function disputeSuffix(round: FreeReviewRound): string {
  const dispute = round.dispute;
  if (!dispute) return "";
  if (dispute.resolution === "withdrawn") return " · 意见已作废";
  if (dispute.resolution === "deferred") return " · 已转独立任务";
  if (dispute.resolution === "upheld") return " · 驳回未获支持";
  if (dispute.supersededAt) return " · 已被新一轮取代";
  if (dispute.debates.at(-1)?.status === "running") return " · 辩论中";
  return deferOnly(round) ? " · 执行者提出越界" : " · 执行者已驳回";
}

/** 没给出结论是哪一类：回合中途断了 / 收尾了没上报（服务端判的，见 `ReviewNoVerdict`）。 */
function causeHead(cause: ReviewNoVerdict): string {
  return cause.kind === "interrupted" ? "中断" : "没上报结论";
}

/**
 * 这一轮没给出结论是哪一类（服务端判的，见 `FreeReviewRound.noVerdict`）：回合中途断了 / 收尾了
 * 没上报。服务端也说不出来（盘上什么都没留下）就照旧叫「异常」。
 */
function noVerdictHead(round: FreeReviewRound): string {
  return round.noVerdict ? causeHead(round.noVerdict) : "异常";
}

/** 「中断 · 模型上游连不上（503）」：审查格结论行和会话里那颗气泡下面同一句。 */
export function noVerdictCauseText(cause: ReviewNoVerdict): string {
  return `${causeHead(cause)} · ${cause.reason}`;
}

/** 执行器原话那一句。没有原话给 null。 */
export function noVerdictSaidText(cause: ReviewNoVerdict | undefined): string | null {
  return cause?.said ? `执行器的原话：「${cause.said}」` : null;
}

/** 结论行那一句里轮号后面的半句：「中断 · 模型上游连不上（503）」。说不出原因的给「异常」。 */
export function noVerdictText(round: FreeReviewRound): string {
  return round.noVerdict ? noVerdictCauseText(round.noVerdict) : noVerdictHead(round);
}

/** 点开那一轮、报告还没有时那一句：「这一轮中断：模型上游连不上（503），报告尚未生成。」 */
export function missingReportText(round: FreeReviewRound): string {
  if (round.status === "reviewing") return "还在审，报告写完会出现在这里。";
  return round.noVerdict ? `这一轮${noVerdictHead(round)}：${round.noVerdict.reason}，报告尚未生成。` : "报告尚未生成。";
}

/** 一轮的结论，记录行右边那一段。 */
export function reviewRoundLabel(round: FreeReviewRound): string {
  if (round.status === "reviewing") return "审查中";
  if (round.conclusion === "verified") return "已通过";
  if (round.conclusion === "verify_failed") return `未通过${disputeSuffix(round)}`;
  return noVerdictHead(round);
}
