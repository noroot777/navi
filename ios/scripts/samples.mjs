// 同一批样本，拿 TypeScript 那边的实现现场算出答案，Swift 测试（Tests/SharedRulesTests.swift）照着对。
// 哪边改了规则另一边没跟上，对应那一条就红。
import { avatarSamples } from "./avatar-samples.mjs";
import { botLines, botSamples } from "./bot-samples.mjs";
import { lineageSamples } from "./lineage-samples.mjs";
import { processSamples } from "./process-samples.mjs";
import { pushSamples } from "./push-samples.mjs";
import { reviewEntrySamples } from "./review-samples.mjs";
import { source } from "./shared-source.mjs";

const NOW = Date.parse("2026-12-30T12:00:00.000Z");
const ago = (hours) => new Date(NOW - hours * 3600_000).toISOString();
let next = 0;
const task = (more = {}) => ({
  id: `t${++next}`, projectId: "p", groupId: null, parentId: null, title: `任务 ${next}`, mode: "single", status: "done", stage: null,
  pinnedAt: null, labels: [], createdAt: ago(100), updatedAt: ago(1), endedAt: null, archived: false, archivedAt: null,
  acceptedMergeMethod: null, acceptedMergeCommit: null, question: null, handoff: null, ...more,
});

export async function samples() {
  const { TASK_STATUS_LABELS, STAGE_LABELS } = await source("shared/src/index.ts");
  const attention = await source("shared/src/task-attention.ts");
  const { statusLine } = await source("mobile/src/lib/statusLine.ts");
  const phone = await source("mobile/src/lib/taskAttention.ts");
  const tree = await source("mobile/src/lib/taskTree.ts");
  const { parseSessionOutput } = await source("shared/src/session-output.ts");
  const { reasoningEffortsFor, MODEL_EFFORT_RULES, CLI_MODEL_PRESETS } = await source("shared/src/cli-presets.ts");
  const { annotationBatchDisplayText } = await source("shared/src/page-annotation-display.ts");
  const { parseAttachmentText, attachmentFile } = await source("shared/src/attachments.ts");
  const { settleNoteQuestion, questionKey, formatQuestionAnswers } = await source("shared/src/questions.ts");

  const { cronError } = await source("shared/src/cron.ts");

  // —— 状态：每种状态 × 每个阶段 × 每样额外的事；团队再配几种执行者 ——
  const prerequisites = (more) => ({ prerequisites: [], dependents: [], waiting: false, holdup: null, blocked: null, conflict: null, launched: false, ...more });
  const link = (step) => ({ taskId: "x", title: "x", step, round: null, movedOn: false });
  const conflict = (state) => ({ targetBranch: "main", conflictFiles: ["a"], handoff: state && { at: ago(1), state, note: null } });
  const extras = [
    {}, { question: "选哪个？" }, { disputeOpen: true }, { monitorRunning: true }, { acceptGateRunning: true }, { upstreamStalled: true },
    { archived: true }, { archived: true, question: "选哪个？" }, { handoff: { direction: "out", pending: false } }, { disputeOpen: true, handoff: { direction: "out", pending: true } },
    { mergeConflict: conflict(null) }, { mergeConflict: conflict("working") }, { mergeConflict: conflict("ended") },
    { prerequisites: prerequisites({ waiting: true }) }, { prerequisites: prerequisites({ waiting: true, prerequisites: [link("running")] }) },
    { prerequisites: prerequisites({ prerequisites: [link("resolving")], waiting: true }) }, { prerequisites: prerequisites({ prerequisites: [link("settled")], blocked: "合不到一起" }) },
    { acceptedMergeMethod: "no_commit" }, { acceptedMergeMethod: "no_commit", acceptedMergeCommit: "abc" }, { question: "选哪个？", monitorRunning: true },
  ];
  const crews = [
    [], [{ status: "running" }], [{ status: "queued" }, { status: "done" }], [{ status: "paused" }], [{ status: "paused", question: "？" }],
    [{ status: "done" }, { status: "failed" }], [{ status: "done", stage: "verify_failed" }], [{ status: "done" }], [{ status: "backlog" }],
    [{ status: "running", upstreamStalled: true }], [{ status: "done", monitorRunning: true }], [{ status: "awaiting_review" }],
    [{ status: "done", stage: "verify_failed", archived: true }],
  ];
  const status = [];
  const add = (item, workers = []) => {
    const line = statusLine(item, workers);
    const words = (list) => list.map(({ text, tone }) => ({ text, tone: tone ?? "plain" }));
    status.push({
      task: item, workers,
      mark: line.indicator, words: words(line.words), brief: words(line.brief),
      accept: attention.isTaskAwaitingAcceptance(item, workers),
      command: phone.needsYourCommand(item, workers),
    });
  };
  for (const state of Object.keys(TASK_STATUS_LABELS)) {
    for (const stage of [null, ...Object.keys(STAGE_LABELS)]) {
      for (const extra of extras) add(task({ status: state, stage, ...extra }));
      add(task({ status: state, stage, parentId: "lead" }));
      for (const crew of crews) {
        const lead = task({ mode: "team", status: state, stage });
        add(lead, crew.map((more) => task({ parentId: lead.id, ...more })));
      }
    }
  }

  // —— 列表：排序、分节、旧的收起哪些 ——
  const lists = [
    [
      task({ updatedAt: ago(1) }), task({ updatedAt: ago(30), stage: "accepted" }), task({ updatedAt: ago(40) }), task({ updatedAt: ago(50), status: "failed" }),
      task({ updatedAt: ago(60), status: "canceled" }), task({ updatedAt: ago(61), status: "backlog" }), task({ updatedAt: ago(62), status: "paused", question: "？" }),
      task({ updatedAt: ago(63), status: "paused" }), task({ updatedAt: ago(70), stage: "accepted", pinnedAt: 5 }), task({ updatedAt: ago(2), pinnedAt: 3 }),
      task({ updatedAt: ago(3), handoff: { direction: "out", pending: false } }), task({ updatedAt: ago(4), handoff: { direction: "out", pending: true } }),
      task({ updatedAt: ago(5), archived: true, archivedAt: ago(5) }), task({ updatedAt: ago(6), parentId: "someone" }), task({ updatedAt: ago(7), projectId: "other" }),
    ],
    [task({ updatedAt: ago(90), status: "canceled" }), task({ updatedAt: ago(80), status: "canceled" }), task({ updatedAt: ago(85), stage: "accepted" })],
    (() => {
      const lead = task({ mode: "team", status: "idle", updatedAt: ago(48) });
      const quiet = task({ mode: "team", status: "idle", stage: "accepted", updatedAt: ago(49) });
      return [lead, task({ parentId: lead.id, updatedAt: ago(48) }), quiet, task({ parentId: quiet.id, status: "done", stage: "verify_failed" }), task({ updatedAt: ago(1) })];
    })(),
  ].map((tasks) => {
    const mine = tasks.filter((item) => item.projectId === "p");
    const fold = (rows) => tree.previewTasksByAge(rows, NOW, tree.keepVisibleFor(tasks));
    const ids = (rows) => rows.map((item) => item.id);
    const shape = (key, rows) => ({ key, all: ids(rows), shown: ids(fold(rows).visible) });
    return {
      now: new Date(NOW).toISOString(), tasks,
      recent: tree.buildTaskTree(mine).map((section) => shape(section.key, section.tasks)),
      loose: shape("loose", tree.sortForList(mine.filter((item) => !item.parentId && !item.archived && tree.visibleOnThisMachine(item)))),
    };
  });

  // —— 派出去的收在谁下面 ——
  const lineages = await lineageSamples({ task, ago, NOW });

  // —— 项目头像、抽屉里的项目 ——
  const avatars = await avatarSamples({ task, ago, NOW });

  // —— 会话正文 ——
  const mark = (value) => `\x1e${JSON.stringify(value)}`;
  const turn = "2026-12-30T10:00:00.000Z";
  const at = (minute) => `2026-12-30T10:${String(minute).padStart(2, "0")}:00.000Z`;
  const old = "2026-08-20T10:00:00.000Z";
  const texts = [
    "", "\n\n", "只有一段老正文\n\n第二段",
    [mark({ t: "agent", seq: 2, turnStartedAt: turn, at: at(1) }), "先看看。", "", "  缩进留着", "", mark({ t: "system", text: "预约了审查", aside: true, at: at(2), seq: 3, turnStartedAt: turn }), "", mark({ t: "agent", seq: 4, turnStartedAt: turn, at: at(3) }), "接着说。", "", mark({ t: "agentEnd", at: at(4), seq: 5, turnStartedAt: turn }), ""].join("\n"),
    [mark({ t: "user", text: "你好\n第二行", at: at(1), seq: 0, turnStartedAt: null }), mark({ t: "user", text: "【审查没过】", by: "system", at: at(2) }), mark({ t: "system", at: at(3) }), mark({ t: "system", text: "说明", level: "notice", at: at(4) })].join("\n"),
    [mark({ t: "agent", seq: 1, turnStartedAt: turn, at: at(1) }), "留着的", mark({ t: "agent", seq: 2, turnStartedAt: turn, deleted: true }), mark({ t: "user", deleted: true, seq: 3 }), mark({ t: "system", deleted: true }), "后面的"].join("\n"),
    ["正文", "> **执行诊断**", "> 报错一堆", "> 又一行", "", "接着的正文", "> **执行诊断**", "> 报错", mark({ t: "agentEnd", at: at(5) })].join("\n"),
    ["干完了。", "", "> 续聊回合异常结束(exit 1)，任务状态不变", "", mark({ t: "agentEnd", at: old })].join("\n"),
    ["干完了。", "", "> 续聊回合异常结束(exit 1)", "", mark({ t: "agentEnd", at: "2026-10-01T00:00:00.000Z" })].join("\n"),
    [mark({ t: "agent", seq: 1, turnStartedAt: turn, at: at(1) }), "> 续聊回合异常结束(exit 1)", mark({ t: "agentEnd", at: old })].join("\n"),
    ["> 本回合以提问暂停,等待答复:「第一段", "", "第二段」", "", mark({ t: "agentEnd", at: old })].join("\n"),
    ["> 分组被暂停,本回合被中止", "", "后来又说了一段", mark({ t: "agentEnd", at: old })].join("\n"),
    ["老正文", "〔系统〕继续（从中断处）", "接着", "〔你 → @claude〕再改改", "好的"].join("\n"),
    [mark({ t: "agent", seq: 1, turnStartedAt: turn, at: at(1) }), "〔系统〕继续（从中断处）", "〔你 → @claude〕这是引用", "\x1e不是记录", "\r"].join("\n"),
    ["一\r", "二\r", mark({ t: "agentEnd", at: at(1), seq: -1 }), mark({ t: "agent", seq: 1.5 }), "三"].join("\n"),
    [mark({ t: "user", text: "当场", clientKey: "a" }), mark({ t: "user", text: "并过来的", clientKeys: ["b", "c"] }), mark({ t: "user", text: "没有", clientKey: "", clientKeys: [] }), mark({ t: "system", text: "不认", clientKey: "d" })].join("\n"),
  ];
  const transcripts = [...texts, ...botLines({ mark, at })].map((text) => ({
    text,
    segments: parseSessionOutput(text).map((seg) => ({
      kind: seg.kind, text: seg.text, at: seg.at, endedAt: seg.endedAt, seq: seg.seq, turnStartedAt: seg.turnStartedAt ?? undefined, raw: seg.raw,
      bySystem: seg.bySystem, aside: seg.aside,
      clientKeys: seg.clientKey || seg.clientKeys ? [seg.clientKey ?? [], seg.clientKeys ?? []].flat() : undefined,
      scheduledAt: seg.botSchedule?.at,
      cut: seg.notice?.kind === "context.cut" ? { cut: seg.notice.cut, trigger: seg.notice.trigger, focus: seg.notice.focus } : undefined,
    })),
  }));

  const notes = ["本回合以提问暂停,等待答复:「选哪个」", "〔系统〕续聊回合以提问结束,等待答复:「甲「乙」丙」(任务状态仍为「完成」)", "续聊回合以提问结束,等待答复:「甲」", "别的"]
    .map((text) => ({ text, value: settleNoteQuestion(text) }));
  const batch = `页面批注批次 3\n批注 #1（按钮）\n用户意见：${JSON.stringify("太大了\n改小")}\n<preview_page_data>{}\n批注 #2（标题）\n用户意见：${JSON.stringify("换个词")}`;
  const annotations = [batch, "页面批注批次 3", "普通的话", batch.replace(JSON.stringify("换个词"), "坏的")].map((text) => ({ text, value: annotationBatchDisplayText(text) }));

  // —— 附件：清单怎么从正文里摘出来，每一份叫什么、取不取得到 ——
  const header = "[用户附带的文件，请用 Read 工具查看以下本地文件]", mac = "/Users/a b/Library/Application Support/dev.navi.mac/uploads";
  const attachments = [
    "", "没有附件", `看这个\n\n${header}\n- ${mac}/2gCdqDs7Uawp-图 1.png\n- /x/data/uploads/a.pdf`, `\n\n${header}\n- /x/a.png`, `一\r\n${header}\r\n\r\n  -  C:\\Navi\\uploads\\a.png  \r\n二\r三`,
    `${header}\n没有清单`, `${header}\n`, `说到 ${header}\n- /x/a.png`, "[用户附带的文件]\n- 甲\n-乙\n- 丙", `甲\n${header}\n- /1\n\n乙\n${header}\n- /2\n- /3\n- `, "[用户附带的文件]]\n- 甲",
  ].map((text) => ({ text, ...parseAttachmentText(text) }));
  const attached = [mac, `${mac}/`, "D:\\Navi\\uploads", "//nas/navi/uploads", null].flatMap((uploads) => [
    `${mac}/2gCdqDs7Uawp-图 1.png`, `${mac}/abcdefghijkl-说明.pdf`, `${mac}/sub/abcdefghijkl-x.png`, `${mac}/`, `${mac}/..`, "/tmp/uploads/UWtGbL61OEJd-image.png", "/x/data/uploads/legacy.JPEG", "/data/uploads/a.heic", "data/uploads/a.png",
    "/x/data/uploads/..", "d:\\navi\\Uploads\\abcdefghijkl-shot.jpg", "\\\\NAS\\navi\\uploads\\abcdefghijkl-.webp", " /x/data/uploads/abcdefghijkl- ", "光一个名字.png", "",
  ].map((path) => ({ path, uploads, ...attachmentFile(path, uploads) })));

  const asked = [
    { question: "选哪个？", options: ["a/b \"引号\"", "反斜杠 \\ 和\n换行\t"], answers: [" 甲 \n"] },
    { question: "两件事 \u0001\u007f\u2028 😀 e\u0301", items: [{ question: "一？", options: ["是", "否"] }, { question: "二？" }], answers: ["是", " "] },
    { question: null, answers: [""] },
  ].map((one) => ({ ...one, key: questionKey({ question: one.question, questionOptions: one.options, questionItems: one.items }), text: formatQuestionAnswers(one.answers) }));

  const crons = ["0 9 * * *", " 0  9 * * 1-5 ", "*/30 * * * *", "0 9 * * *x", "0 9 * *", "", "60 9 * * *", "5-1 * * * *", "*/0 * * * *", "0,15,30 8-18/2 1 1 0", "0, * * * *", "0 9 * * 7", "0 9 0 * *", "0 9 * * MON", "99999999999999999999 * * * *"]
    .map((text) => ({ text, value: cronError(text) }));

  // —— 智能水平 ——
  const probed = { "claude-opus-5-5": ["low", "high", "xhigh"], haiku: [], "openai/gpt-9": ["minimal"] };
  const names = [
    null, "", "没听过的", "OpenAI/gpt-9", "gpt-9", "claude-opus-5-5", "x/claude-opus-5-5:high", "haiku", "claude-haiku-4-5", "gpt-5.6-luna-fast", "anthropic/claude-opus-4-8:max", "google/gemini:weird",
    ...MODEL_EFFORT_RULES.map(({ match }) => [match.provider, `${match.mode === "suffix" ? "m" : ""}${match.model ?? "any"}`].filter(Boolean).join("/")),
  ];
  const efforts = Object.keys(CLI_MODEL_PRESETS).flatMap((type) => [...names, ...CLI_MODEL_PRESETS[type]].flatMap((model) => [
    { type, model, probed: null, levels: reasoningEffortsFor(type, model) },
    { type, model, probed, levels: reasoningEffortsFor(type, model, probed) },
  ]));

  // —— 历轮审查：两处的记录并成一列，怎么说 ——
  const { shownReviewRounds } = await source("mobile/src/lib/reviewRounds.ts");
  const older = (round, status, conclusion, more = {}) => ({ round, where: "inline", reviewTaskId: null, reviewTaskStatus: status, conclusion, reportMarkdown: "", screenshots: [], ...more });
  const round = (n, status, conclusion, more = {}) => ({ round: n, status, conclusion, reviewedCommit: null, reportMarkdown: "", screenshots: [], dispute: null, startedAt: ago(2), endedAt: ago(1), ...more });
  const run = (id, hours, rounds, more = {}) => ({ id, reviewerName: "小审", target: { kind: "workspace" }, status: "failed", currentRound: rounds.length, createdAt: ago(hours), rounds, ...more });
  const dispute = (more) => ({ dispute: { reason: "", deferReason: null, resolution: null, supersededAt: null, debates: [], ...more } });
  const turned = [
    {}, dispute({ reason: "不对" }), dispute({ deferReason: "不归这儿" }), dispute({ reason: "不对", deferReason: "不归这儿" }), dispute({ reason: "不对", debates: [{ status: "done" }, { status: "running" }] }),
    dispute({ reason: "不对", debates: [{ status: "running" }, { status: "done" }] }), dispute({ reason: "不对", supersededAt: ago(1) }), ...["withdrawn", "deferred", "upheld"].map((resolution) => dispute({ reason: "不对", resolution, supersededAt: ago(1) })),
  ].map((more, index) => round(index + 1, "failed", "verify_failed", { reportMarkdown: "# 报告", screenshots: ["a.png"], ...more }));
  const silent = [
    {}, { noVerdict: { kind: "interrupted", reason: "模型上游连不上（503）", said: "overloaded" } }, { noVerdict: { kind: "unreported", reason: "没有交卷" }, reportMarkdown: "写了一半" }, { noVerdict: { kind: "interrupted", reason: "断了", said: "" }, expiredScreenshots: ["a", "b"] },
  ].map((more, index) => round(index + 1, "error", null, more));
  const reviews = [
    { old: { rounds: [] }, free: null },
    { old: { rounds: [older(1, "done", "verify_failed", { reportMarkdown: "旧报告", screenshots: ["x.png"] }), older(2, "done", null), older(3, "canceled", null, { where: "task" }), older(4, "running", null), older(5, "done", "verified")] }, free: null },
    {
      old: { rounds: [older(1, "done", "verified")] },
      free: { reviews: [
        run("late", 1, [round(1, "reviewing", null, { endedAt: null, noVerdict: { kind: "interrupted", reason: "上一回合断了", said: "x" } })]), run("merged", 9, [round(1, "passed", "verified")], { target: { kind: "accepted_merge", branch: "main", mergeCommit: "0123456789abcdef" } }),
        run("silent", 5, silent, { reviewerName: "" }), run("first", 8, turned, { target: undefined }), run("empty", 7, []),
      ] },
    },
  ].map((one) => ({ ...one, shown: shownReviewRounds(one.old, one.free) }));

  // —— 此刻能不能派审、约审、按意见修复 ——
  const reviewing = await reviewEntrySamples({ task, ago });

  return {
    process: await processSamples(),
    reviews,
    reviewing,
    status,
    lists,
    lineages,
    avatars,
    bots: await botSamples({ task, ago, NOW, mark, at }),
    transcripts,
    notes,
    annotations,
    attachments,
    attached,
    efforts,
    asked,
    crons,
    pushes: await pushSamples(),
  };
}
