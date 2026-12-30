// 任务页上的历轮审查（lib/reviewRounds.ts）。跑：cd mobile && npm run test:review-rounds
// 审查记在两处：自由工作流的一场场派审，和更早那种一轮一轮的验证。手机曾经只读后一处，任务明明审过、手机上却一轮
// 都没有（2026-12-31 审查 R2）。钉住：两处都进来、同是第 1 轮也分得清、说法和电脑上一样、截图去对的那一处取。
import assert from "node:assert/strict";
import { reviewFilePath, reviewReads, shownReviewRounds } from "../src/lib/reviewRounds.ts";

const round = (n, status, conclusion, more = {}) => ({ round: n, status, conclusion, reportMarkdown: "", screenshots: [], dispute: null, startedAt: "", endedAt: null, ...more });
const run = (id, at, rounds, more = {}) => ({ id, reviewerName: "小审", createdAt: `2026-12-30T0${at}:00:00.000Z`, rounds, ...more });
const old = { rounds: [{ round: 1, where: "inline", reviewTaskId: null, reviewTaskStatus: "done", conclusion: "verified", reportMarkdown: "好", screenshots: ["a b.png"] }] };

// 服务端把最近一场排在最前。
const shown = shownReviewRounds(old, { reviews: [
  run("r2", 5, [round(1, "reviewing", null)]),
  run("m", 2, [round(1, "passed", "verified")], { target: { kind: "accepted_merge", branch: "main", mergeCommit: "0123456789" } }),
  run("r1", 1, [
    round(1, "failed", "verify_failed", { reportMarkdown: "# 不行", screenshots: ["1.png"], dispute: { reason: "不对", debates: [] } }),
    round(2, "error", null, { noVerdict: { kind: "interrupted", reason: "模型上游连不上（503）", said: "overloaded" } }),
  ]),
] });
assert.deepEqual(shown.map((one) => [one.key, one.title, one.label, one.verdict]), [
  ["1-inline", "第 1 轮审查", "已通过", "passed"],
  ["r1:1", "第 1 轮审查", "未通过 · 执行者已驳回", "failed"],
  ["r1:2", "第 2 轮审查", "中断", "none"],
  ["r2:1", "第 1 轮审查", "审查中", "running"],
  ["m:1", "合并结果审查 · 01234567", "已通过", "passed"],
]);
assert.equal(shown[1].report, "# 不行");
assert.equal(shown[2].missing, "这一轮中断：模型上游连不上（503），报告尚未生成。");
assert.equal(shown[2].said, "执行器的原话：「overloaded」");
assert.equal(shownReviewRounds(old, null).length, 1, "不是自由工作流的任务");

// 两处各读各的：一处没读成，另一处的照样给出去，没读成的那处不写成「没有」（界面据此留着上回的）。
const got = (value) => ({ status: "fulfilled", value });
const down = { status: "rejected", reason: new Error("断了") };
assert.deepEqual(reviewReads(got(old), down), { old, error: down.reason });
assert.deepEqual(reviewReads(down, got({ reviews: [] })), { runs: { reviews: [] }, error: down.reason });
assert.deepEqual(reviewReads(got(old), got(null)), { old, error: null });
assert.equal(shownReviewRounds(undefined, undefined).length, 0);

assert.equal(reviewFilePath(shown[0], "a b.png"), "review/file?round=1&name=a%20b.png");
assert.equal(reviewFilePath(shown[1], "1.png"), "free-workflow/review-file?run=r1&round=1&name=1.png");

console.log("PASS review rounds: dispatched reviews and older verifications share one list, rounds with the same number stay apart, wording matches the desktop, and screenshots come from the right place");
