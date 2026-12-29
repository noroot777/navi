import { and, eq, isNull, sql } from "drizzle-orm";
import { freeReviewRounds, freeReviewRuns, reviewAdvices } from "./db/schema.js";

// 「这一轮挂着一条等用户裁定的驳回」的 SQL 判据。单独一个文件、只依赖表定义：裁定那一路
// （free-review-dispute.ts）和任务投影（task-store.ts 的 `disputeOpen`）都从这里取，后者不必为了
// 一个条件去引整条裁定链路。

/**
 * 同 `hasDispute` 的 SQL 版：查询与 CAS 都用它，不各写一份 `IS NOT NULL`。两边口径一偏（老数据
 * 或接力载荷里理由是空串），裁定闸按 SQL 认定「有驳回、等裁定」挡住预约，界面按
 * `hasDispute` 认定「没驳回」不给卡——用户看得见「等裁定」，却找不到能裁的那一条。
 */
export const disputeWritten = sql`(coalesce(${freeReviewRounds.disputeReason}, '') <> '' or coalesce(${freeReviewRounds.disputeDeferReason}, '') <> '')`;

/**
 * 「等着用户裁定」的那组条件（不含任务过滤）：驳回已写下、没裁定、没被用户新派的审查取代、
 * 是工作区审查。按任务查（`unresolvedDisputes`）、跨任务查（`openDisputeTargets`）和任务列表
 * 那一格（`disputeOpen`）共用这一份，各写一遍的话，飞书推出去的卡、审查面板上的卡和侧栏那颗点
 * 迟早不是同一批。
 */
export const awaitingRuling = and(
  eq(freeReviewRuns.targetKind, "workspace"),
  disputeWritten,
  isNull(freeReviewRounds.disputeResolution),
  isNull(freeReviewRounds.disputeSupersededAt),
);

/**
 * 上面那组里**真要用户来裁**的：顾问还在看的（advice/）不算，看完多半用不着他。「等你裁定」的推送、卡片和列表
 * 那颗点用这一份；裁定闸、裁定本身和预约仍按上面那一份，驳回在顾问那里时同样还没有裁定。
 */
export const awaitingUserRuling = and(awaitingRuling, sql`not exists (select 1 from ${reviewAdvices}
  where ${reviewAdvices.runId} = ${freeReviewRounds.runId} and ${reviewAdvices.round} = ${freeReviewRounds.round}
    and ${reviewAdvices.trigger} = 'dispute'
    and (${reviewAdvices.status} = 'running' or (${reviewAdvices.decidedBy} = 'advisor' and ${reviewAdvices.resumeEpoch} is not null)))`);
