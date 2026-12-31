// 熔断那一刻：先问顾问，还是（问过了又熔断）直接去找用户。由审查收尾调用（free-review-finalization.ts），排在
// 修复交接发出之前 —— 顾问在跑、或者在等用户选的时候，那份交接根本不存在，不靠事后去撤。
//
//  · 这一轮里有没问过的谱系，而且设了顾问 → 问（同一条谱系只问出一次判断；没问成的停下来等用户，下次熔断还问）。
//  · 这一轮里有谱系问过、也给出过结论，改完还是回来了 → 不再问，停下来找用户：带上顾问当时的建议、执行者的
//    表态、这次还在的问题。两样同时有时以这一种为先：一次只停一处。
//  · 都不是 → 交回 null，照没有顾问时的流程走。
//
// 自动复审的次数用完时也问：那一刻本来就停着等用户，先把顾问的判断备好；纯技术的结论不越过用户定的次数自己
// 开修，等他点「按意见修复」时随交接带上。
import { and, eq } from "drizzle-orm";
import { REVIEW_ADVICE_STANCE_LABELS, type AdviceQuestion, type ReviewAdviceStanceKind } from "@navi/shared/review-advice";
import { readsPlain } from "../choice-question-check.js";
import { db } from "../db/index.js";
import { freeReviewRuns, regressionEvidence, reviewAdvices, tasks } from "../db/schema.js";
import { readFreeReviewReport } from "../free-review-files.js";
import { armFollowUpFreeReview } from "../free-review-reservations.js";
import { commitFinalizationStep, finalizationStep } from "../regression-finalization.js";
import { extractReportFindings } from "../review-history.js";
import { assertReviewAuthority, ReviewSuperseded, settlementAuthority } from "../review-ownership.js";
import { roundLineages, type LineageStep } from "../review-recurrence.js";
import { deliverOwed } from "./decide.js";
import { launchAdvice } from "./run.js";
import { advisorOf } from "./settings.js";
import { adviceById, advicesOf, adviceValues, answered, askedAbout, moveAdvice, type AdviceRow } from "./store.js";

type RunRow = typeof freeReviewRuns.$inferSelect;
type EvidenceRow = typeof regressionEvidence.$inferSelect;

/** 现在在等谁：`asking` 等顾问，`waiting` 等用户选。 */
type BreakerStop = "asking" | "waiting";

type Plan = { kind: "ask"; lineages: string[] } | { kind: "recurred"; lineages: string[]; previous: AdviceRow; steps: LineageStep[] };

export function planBreaker(steps: readonly LineageStep[], rows: readonly AdviceRow[], advisor: boolean): Plan | null {
  const roots = [...new Set(steps.map((step) => step.root))];
  const before = askedAbout(rows, roots);
  const previous = before.filter(answered).at(-1);
  if (previous) {
    const back = steps.filter((step) => previous.lineages.includes(step.root));
    return { kind: "recurred", lineages: roots, previous, steps: back };
  }
  const fresh = roots.filter((root) => !before.some((row) => row.lineages.includes(root)));
  return fresh.length && advisor ? { kind: "ask", lineages: roots } : null;
}

/** 放得进题面的那种话：太长、或者满是代码里的名字，就不抄（用户看不懂的不如不放）。 */
const quotable = (text: string | null | undefined): string | null => {
  const line = text?.replace(/\s+/g, " ").trim() ?? "";
  return line && line.length <= 200 && readsPlain(line) ? line : null;
};

/**
 * 问过又回来了的那道题。三个选项都是用户感觉得到的差别：重来一次、照旧再试一次、就这样收下。
 */
export function recurredQuestion(input: { previous: AdviceRow; phenomena: readonly string[] }): AdviceQuestion {
  const { previous } = input;
  const seen = input.phenomena.map(quotable).filter((text): text is string => !!text).slice(0, 2);
  const stance = previous.stance as ReviewAdviceStanceKind | null;
  const unheeded = previous.decidedBy === "advisor" && (stance === "reject" || stance === "partial");
  const picked = previous.chosen !== null ? previous.question?.choices[previous.chosen - 1]?.label : null;
  const context = [
    seen.length ? `这次还在的问题：${seen.join("；")}` : null,
    quotable(previous.submission?.summary) ? `顾问当时的判断：${quotable(previous.submission?.summary)}` : null,
    picked ? `你当时选的是：${picked}` : null,
    stance ? `执行者对顾问的判断${REVIEW_ADVICE_STANCE_LABELS[stance]}${quotable(previous.stanceSummary) ? `：${quotable(previous.stanceSummary)}` : ""}` : null,
  ].filter((line): line is string => !!line);
  return {
    summary: "同一个问题换过办法还是没解决，要定的是接下来怎么办。",
    ...(context.length ? { context } : {}),
    choices: [
      {
        label: unheeded ? "按顾问当时的建议重做这一块" : "放掉现在的做法，换个简单的重做",
        sees: "这一块从头换个做法，你要的东西还在，这个问题大概率不再出现",
        loses: "要再等一段时间，已经做好的部分有些会推倒重来",
      },
      {
        label: "照现在的做法再改一次",
        sees: "用法和现在一样，只把这次还在的问题再改一遍",
        loses: "前几次都是这么改的，改完你可能还会遇到它",
      },
      {
        label: "就按现在的样子交付",
        sees: "现在就能用，不用再等，这个问题先留着",
        loses: "用的时候可能会碰到上面说的这个问题",
        stop: true,
      },
    ],
    recommended: 1,
    recommendReason: unheeded ? "顾问的建议上次没有照做，问题也确实还在" : "同一个做法已经改过几次都没好，再改一次多半还是一样",
  };
}

async function valuesFor(plan: Plan, state: { run: RunRow; epoch: number; repair: boolean; advisor: Awaited<ReturnType<typeof advisorOf>> }) {
  const { run, epoch, repair, advisor } = state;
  const base = { taskId: run.taskId, epoch, runId: run.id, round: run.currentRound, lineages: plan.lineages };
  if (plan.kind === "ask") {
    return adviceValues({
      ...base, trigger: "breaker", status: "running", repairAfter: repair,
      agentType: advisor!.agentType, executorId: advisor!.executorId, model: advisor!.model, reasoningEffort: advisor!.reasoningEffort,
    });
  }
  const findings = (() => {
    try { return extractReportFindings(readFreeReviewReport(run.taskId, run.id, run.currentRound)); } catch { return []; }
  })();
  return adviceValues({
    ...base, trigger: "recurred", status: "awaiting_user", previousId: plan.previous.id, resumeEpoch: epoch, repairAfter: repair,
    question: recurredQuestion({ previous: plan.previous, phenomena: plan.steps.map((step) => findings[step.finding - 1] ?? "") }),
  });
}

/**
 * 交回 null = 没有插手，照原流程走；不是 null 就在审查结论写进时间线之后调 `start`，真正去问（或把题摆出来）。
 *
 * 审查收尾时调一次（可重入：收尾中途断了会整段重来，靠步骤记号和已有的那一行认）。`repair` = 本来要自动发修复：
 * 这一笔就占掉「发修复」那一步，同一个事务里照样把复审预约上。
 */
export async function adviseBreaker(state: EvidenceRow, run: RunRow, opts: { repair: boolean; at: string }): Promise<{ stop: BreakerStop; start: () => Promise<void> } | null> {
  const rows = await advicesOf(run.taskId);
  let row = rows.find((item) => (item.trigger === "breaker" || item.trigger === "recurred")
    && item.runId === run.id && item.round === run.currentRound) ?? null;
  if (!row) {
    const task = (await db.select().from(tasks).where(eq(tasks.id, run.taskId))).at(0);
    if (!task) return null;
    const steps = await roundLineages(run.taskId, run.id, run.currentRound);
    const advisor = steps.length ? await advisorOf(task) : null;
    const plan = steps.length ? planBreaker(steps, rows, !!advisor) : null;
    if (!plan) return null;
    const values = await valuesFor(plan, { run, epoch: task.directionEpoch, repair: opts.repair, advisor });
    try {
      const mine = await commitFinalizationStep(state.directory, state.generation, opts.repair ? "repair" : "advice", async (transaction) => {
        const authority = settlementAuthority(state);
        await assertReviewAuthority(transaction, authority);
        const fresh = (await transaction.select().from(tasks).where(eq(tasks.id, run.taskId)))[0];
        if (!fresh || fresh.directionEpoch !== authority.target?.directionEpoch || fresh.directionEpoch !== values.epoch) throw new ReviewSuperseded();
        // 审查都出结论了，之前那次询问（要是还挂着没收掉）问的已经不是这一轮。
        await transaction.update(reviewAdvices).set({ status: "superseded", endedNote: "还没问完，又有了新一轮审查", finishedAt: opts.at })
          .where(and(eq(reviewAdvices.taskId, run.taskId), eq(reviewAdvices.status, "running")));
        await transaction.insert(reviewAdvices).values(values);
        if (opts.repair) await armFollowUpFreeReview(run.taskId, run, opts.at, transaction);
      });
      if (!mine) return null;
    } catch (error) {
      // 本来要发修复的那一种照原样往外抛（整份收尾按「已经换了方向」了结）；只是停着等用户的，不插手就是了。
      if (opts.repair || !(error instanceof ReviewSuperseded)) throw error;
      return null;
    }
    row = (await adviceById(values.id))!;
  }
  const started = row;
  const start = () => finalizationStep(state.directory, state.generation, "advice-start", async () => {
    // 上一道没人答、又被这一轮盖过去的题不再等了。
    for (const stale of rows) {
      if (stale.id !== started.id && stale.status === "awaiting_user" && stale.trigger !== "dispute") {
        await moveAdvice(stale.id, "awaiting_user", { status: "superseded", endedNote: "还没有定，又有了新一轮审查" });
      }
    }
    if (started.status === "running") await launchAdvice(started);
    else if (started.status === "awaiting_user" && started.resumeEpoch !== null) await deliverOwed(started);
  });
  return { stop: started.trigger === "recurred" ? "waiting" : "asking", start };
}

/** 时间线上审查结论后面接的那一句：接下来在等谁。 */
export const breakerStopText = (stop: "asking" | "waiting", repair: boolean): string => stop === "waiting"
  ? "这个问题问过顾问、改过还是回来了，先停下来等你定。"
  : repair ? "先请顾问看一眼方向，再接着修。" : "已经请顾问看方向；看完由你决定怎么办。";
