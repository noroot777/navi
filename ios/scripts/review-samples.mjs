// 「派审查」「按意见修复」那两颗键的样本：每种任务状态 × 审查走到哪一步，答案由电脑端的判据现算。
import { source } from "./shared-source.mjs";

export async function reviewEntrySamples({ task, ago }) {
  const { freeReviewView, reviewLocked } = await source("web/src/free-workflow/freeReviewCopy.ts");
  const { reviewsHere, reviewButtonLabel, reviewDialogTitle, repairOffer } = await source("web/src/free-workflow/reviewEntry.ts");
  const { MAX_FREE_REVIEW_RETRIES } = await source("shared/src/free-workflow.ts");

  const round = (n, more = {}) => ({
    round: n, status: "failed", conclusion: "verify_failed", reviewedCommit: "aaa", reviewedFingerprint: "v1:now", reportMarkdown: "", screenshots: [], dispute: null,
    startedAt: ago(2), endedAt: ago(1), ...more,
  });
  const run = (id, status, rounds, more = {}) => ({ id, reviewerName: "小审", status, currentRound: rounds.length, retryLimit: 1, target: { kind: "workspace" }, createdAt: ago(1), rounds, ...more });
  const stopped = (...rounds) => run("new", "stopped", rounds);
  const dispute = (more) => round(1, { dispute: { at: ago(1), reason: "不对", deferReason: null, resolution: null, supersededAt: null, debates: [], ...more } });
  const armed = (more = {}) => ({ reviewReservation: { armed: true, reviewerId: "r", checkMode: "logic", retryLimit: 1, note: null, override: null, runId: null, ...more } });
  const merged = run("post", "reviewing", [round(1, { status: "reviewing", conclusion: null })], { target: { kind: "accepted_merge", mergeCommit: "abc" } });
  const state = (reviews, more = {}) => ({
    reviews, advices: [], selectedReviewerId: null, workspaceHead: "aaa", workspaceDirty: false, workspaceFingerprint: "v1:now",
    reviewReservation: { armed: false, reviewerId: null, checkMode: null, retryLimit: null, note: null, override: null, runId: null }, ...more,
  });
  const old = { reviewedFingerprint: null };
  const states = [
    null, state([]), state([merged]), state([], armed()),
    state([run("new", "reviewing", [round(1), round(2, { status: "reviewing", conclusion: null })])]), state([run("new", "reviewing", [])], armed()),
    state([run("new", "passed", [round(1, { status: "passed", conclusion: "verified" })])]), state([run("new", "passed", [round(1, { conclusion: "verified" })])], { workspaceFingerprint: "v1:later" }),
    state([run("new", "failed", [round(1, { status: "error", conclusion: null })])]), state([run("new", "failed", []), run("old", "stopped", [round(1)])]),
    state([stopped(round(1))]), state([merged, stopped(round(1), round(2))]), state([stopped(round(1))], armed({ runId: "new" })), state([stopped(round(1))], armed()),
    // 对不对得上现在的代码：指纹、提交号、说不准。
    state([stopped(round(1))], { workspaceFingerprint: "v1:later" }), state([stopped(round(1))], { workspaceFingerprint: null }), state([stopped(round(1, { reviewedFingerprint: "unknown" }))]),
    state([stopped(round(1, { reviewedFingerprint: "unknown", disputedFingerprint: "v1:was" }))]),
    state([stopped(round(1, old))]), state([stopped(round(1, old))], { workspaceHead: "bbb" }), state([stopped(round(1, old))], { workspaceDirty: true }), state([stopped(round(1, old))], { workspaceDirty: null }),
    state([stopped(round(1, old))], { workspaceHead: null }), state([stopped(round(1, { ...old, reviewedCommit: null }))]), state([stopped(round(1), round(2, { ...old, reviewedCommit: null }))]),
    state([stopped(round(1, { conclusion: null }))]), state([stopped(round(1), round(2, { conclusion: null }))]),
    // 驳回走到哪一步。
    ...[{}, { deferReason: "越界", reason: "" }, { supersededAt: ago(1) }, { resolution: "upheld" }, { resolution: "withdrawn" }, { resolution: "deferred" }, { debates: [{ status: "running" }] }].map((more) => state([stopped(dispute(more))])),
    ...[null, "upheld", "withdrawn"].map((resolution) => state([stopped({ ...dispute({ resolution, supersededAt: ago(1) }), reviewedFingerprint: "v1:was", disputedFingerprint: "v1:now" })])),
    state([stopped(round(1)), run("old", "stopped", [dispute({})])]), state([stopped(round(1)), run("old", "stopped", [dispute({ resolution: "withdrawn" })])]),
    // 顾问。
    ...["running", "awaiting_user", "decided"].map((status) => state([stopped(round(1))], { advices: [{ status, question: { summary: "选哪个" } }] })), state([stopped(round(1))], { advices: [{ status: "awaiting_user", question: null }] }),
  ];

  const free = (more) => task({ workflowMode: "free", ...more });
  const tasks = [
    ...["backlog", "queued", "running", "paused", "done", "failed", "canceled", "idle", "awaiting_review"].map((status) => free({ status })),
    free({ status: "paused", question: "选哪个？" }), free({ status: "paused", resumePrompt: "接着做" }), free({ question: "续聊里问的" }), free({ status: "paused", question: "", resumePrompt: "" }),
    ...["accepted", "merged", "verify_failed", "awaiting_acceptance"].map((stage) => free({ stage })), free({ status: "running", stage: "accepted" }),
    free({ archived: true }), free({ handoff: { direction: "out", pending: false } }), free({ handoff: { direction: "out", pending: true } }), free({ handoff: { direction: "in", pending: false } }),
    task({}), task({ workflowMode: "preset" }), free({ mode: "team" }), free({ mode: "duet" }), free({ parentId: "lead" }), free({ reviewOf: "other" }),
  ];
  const answer = (item, now) => {
    // 归档的、接力出去的，电脑上是一颗灰键，手机上不摆。
    if (!reviewsHere(item) || item.archived || item.handoff?.direction === "out") return null;
    const view = freeReviewView(now, item);
    return {
      // 预约那几种用对话框的叫法：菜单里的一项说的是点下去做什么。
      label: !view.reviewing && view.reservationMode ? reviewDialogTitle(view) : reviewButtonLabel(view),
      reserves: view.reservationMode, armed: view.reservationArmed, enabled: !reviewLocked(item) && !view.reviewing,
      // 点不动的不摆。
      repair: repairOffer(now, item)?.enabled ? `${view.stoppedRun.id}:${view.stoppedRun.currentRound}` : null,
    };
  };
  return { maxRetries: MAX_FREE_REVIEW_RETRIES, entries: tasks.flatMap((item) => states.map((now) => ({ task: item, state: now, entry: answer(item, now) }))) };
}
